#!/usr/bin/env node
// Run: node --import tsx apps/desktop/src/main/agent/directSteer.selfcheck.mjs
//
// Direct mid-run steer (no follow-up queueing):
//   1. Real pi Agent with steeringMode 'all' drains 2 rapid steers together at
//      the next boundary (right after a tool finishes), in send order.
//   2. residentSessions.steerResident calls session.steer (not followUp), gates
//      idle/full, and releases its per-session lock.
//   3. clearSteeringKeepingFollowUp drops steering, keeps/replays followUp, stays
//      a sync no-op when there is nothing to do, and combined with
//      abortKeepingQueue on a real Agent keeps stopped steering out while a
//      followUp survives for the next prompt.
//   4. Source wiring: agentIpc routes live sends through steerResident /
//      sandboxSteer and guards hidden turns; piSession + agentWorker set
//      steeringMode 'all', clear steering on abort, and the worker bumps turns
//      on user message_end instead of turn_start.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '@earendil-works/pi-agent-core'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const here = dirname(fileURLToPath(import.meta.url))
const { clearSteeringKeepingFollowUp, abortKeepingQueue } = await import('./queueOps.ts')
const residents = await import('./residentSessions.ts')
const { MAX_SESSION_QUEUE } = await import('./runRegistry.ts')

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const MODEL = {
  id: 'fake',
  name: 'fake',
  api: 'openai-completions',
  provider: 'fake',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 1000,
}
const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}
const assistant = (text, stopReason) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: 'fake',
  provider: 'fake',
  model: 'fake',
  usage: USAGE,
  stopReason,
  timestamp: Date.now(),
})
const user = (t) => ({ role: 'user', content: [{ type: 'text', text: t }], timestamp: Date.now() })
const userText = (m) =>
  typeof m.content === 'string'
    ? m.content
    : Array.isArray(m.content)
      ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join('')
      : ''

// ── 1. real Agent + steeringMode 'all': both rapid steers land together after tool ──
{
  const streamCalls = []
  const events = []
  let call = 0
  let releaseTool
  const toolGate = new Promise((r) => {
    releaseTool = r
  })
  let enterTool
  const toolEntered = new Promise((r) => {
    enterTool = r
  })

  const streamFn = async (_model, context) => {
    call++
    const n = call
    streamCalls.push({ n, messages: context.messages.map((m) => ({ role: m.role, text: userText(m) })) })
    const final =
      n === 1
        ? {
            ...assistant('', 'toolUse'),
            content: [{ type: 'toolCall', id: 'tc-1', name: 'slow_tool', arguments: {} }],
          }
        : assistant('done', 'stop')
    let resolveResult
    const resultP = new Promise((r) => {
      resolveResult = r
    })
    const partial = { ...assistant('', undefined), content: [] }
    const gen = (async function* () {
      yield { type: 'start', partial }
      resolveResult(final)
      yield { type: 'done' }
    })()
    return { [Symbol.asyncIterator]: () => gen, result: () => resultP }
  }
  const tools = [
    {
      name: 'slow_tool',
      label: 'Slow tool',
      description: 'slow',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        enterTool()
        await toolGate
        return { content: [{ type: 'text', text: 'ok' }], details: {} }
      },
    },
  ]
  const agent = new Agent({
    streamFn,
    steeringMode: 'all',
    initialState: { model: MODEL, systemPrompt: 's', tools, messages: [] },
  })
  agent.subscribe((e) => {
    if (e.type === 'message_end') {
      events.push(`message_end:${e.message.role}${e.message.role === 'user' ? `:${userText(e.message)}` : ''}`)
    } else if (e.type === 'turn_start' || e.type === 'turn_end' || e.type === 'agent_end') {
      events.push(e.type)
    }
  })

  const run = agent.prompt('go')
  await toolEntered
  agent.steer(user('S1'))
  agent.steer(user('S2'))
  releaseTool()
  await run

  check('steeringMode all: only 2 assistant stream calls (both steers injected before call 2)', streamCalls.length === 2, String(streamCalls.length))
  const second = streamCalls[1]
  const tail = second ? second.messages.slice(-2).map((m) => `${m.role}:${m.text}`) : []
  check(
    'steeringMode all: second LLM call sees S1 then S2 in exact send order',
    tail[0] === 'user:S1' && tail[1] === 'user:S2',
    JSON.stringify(tail),
  )
  const s1Idx = events.indexOf('message_end:user:S1')
  const s2Idx = events.indexOf('message_end:user:S2')
  const toolTurnEndIdx = events.indexOf('turn_end')
  const secondAssistantIdx = events.indexOf('message_end:assistant', s2Idx + 1)
  check(
    'steeringMode all: both steered messages arrive together right after the tool turn',
    s1Idx > toolTurnEndIdx && s2Idx === s1Idx + 1 && secondAssistantIdx > s2Idx,
    events.join(','),
  )
  check('steeringMode all: no messages left queued after the run', !agent.hasQueuedMessages())
}

// ── 2. steerResident behavior + lock cleanup ──
function makeResident(overrides = {}) {
  const calls = { steer: [], followUp: [] }
  const session = {
    isStreaming: true,
    pendingMessageCount: 0,
    isCompacting: false,
    async steer(text) {
      calls.steer.push(text)
    },
    async followUp(text) {
      calls.followUp.push(text)
    },
    clearQueue() {
      return { steering: [], followUp: [] }
    },
    ...overrides,
  }
  return {
    resident: { session, manager: {}, lastUsedAt: Date.now(), promptInputsFingerprint: '' },
    calls,
  }
}

{
  const id = 'steer-live'
  const { resident, calls } = makeResident()
  residents.setResident(id, resident)
  const r = await residents.steerResident(id, 'hello')
  check('steerResident streaming returns { ok: true, queued: true }', r.ok === true && r.queued === true, JSON.stringify(r))
  check('steerResident calls session.steer (NOT followUp)', calls.steer.join(',') === 'hello' && calls.followUp.length === 0, JSON.stringify(calls))
  check('steerResident lock map empty after call', residents.getResidentLockCount() === 0, String(residents.getResidentLockCount()))
  residents.deleteResident(id)
}

{
  const id = 'steer-idle'
  const { resident, calls } = makeResident({ isStreaming: false })
  residents.setResident(id, resident)
  const r = await residents.steerResident(id, 'hello')
  check('steerResident idle → E_SESSION_IDLE', r.ok === false && r.fatiaoCode === 'E_SESSION_IDLE', JSON.stringify(r))
  check('steerResident idle calls neither steer nor followUp', calls.steer.length === 0 && calls.followUp.length === 0)
  residents.deleteResident(id)
}

{
  const id = 'steer-full'
  const { resident, calls } = makeResident({ pendingMessageCount: MAX_SESSION_QUEUE })
  residents.setResident(id, resident)
  const r = await residents.steerResident(id, 'hello')
  check('steerResident at cap → E_QUEUE_FULL', r.ok === false && r.fatiaoCode === 'E_QUEUE_FULL', JSON.stringify(r))
  check('steerResident full calls neither steer nor followUp', calls.steer.length === 0 && calls.followUp.length === 0)
  residents.deleteResident(id)
}

{
  const id = 'steer-throw'
  const { resident } = makeResident({
    async steer() {
      throw new Error('boom')
    },
  })
  residents.setResident(id, resident)
  const r = await residents.steerResident(id, 'hello')
  check('steerResident steer throw → { ok: false, message }', r.ok === false && r.message === 'boom', JSON.stringify(r))
  check('steerResident lock map empty after throw', residents.getResidentLockCount() === 0, String(residents.getResidentLockCount()))
  residents.deleteResident(id)
}

{
  const ids = ['steer-c1', 'steer-c2']
  for (const id of ids) {
    const { resident } = makeResident({
      async steer() {
        await sleep(3)
      },
    })
    residents.setResident(id, resident)
  }
  const results = await Promise.all(
    ids.flatMap((id) => [0, 1, 2].map((i) => residents.steerResident(id, `${id}:${i}`))),
  )
  check('steerResident concurrent calls all succeed', results.every((r) => r.ok === true), JSON.stringify(results))
  check('steerResident lock map empty after concurrent calls', residents.getResidentLockCount() === 0, String(residents.getResidentLockCount()))
  for (const id of ids) residents.deleteResident(id)
}

// ── 3. clearSteeringKeepingFollowUp behavior ──
{
  let steering = ['s1', 's2']
  let followUp = ['f1', 'f2']
  const replayed = []
  let clearCalls = 0
  const session = {
    getSteeringMessages: () => steering,
    clearQueue() {
      clearCalls++
      const snap = { steering: [...steering], followUp: [...followUp] }
      steering = []
      followUp = []
      return snap
    },
    async followUp(text) {
      replayed.push(text)
      followUp.push(text)
    },
  }
  const pending = clearSteeringKeepingFollowUp(session)
  check('clearSteeringKeepingFollowUp clears synchronously and returns replay promise', clearCalls === 1 && pending instanceof Promise)
  await pending
  check('clearSteeringKeepingFollowUp drops steering', steering.length === 0, JSON.stringify(steering))
  check('clearSteeringKeepingFollowUp replays only followUp in order', replayed.join(',') === 'f1,f2' && followUp.join(',') === 'f1,f2', JSON.stringify({ replayed, followUp }))
}

{
  let clearCalls = 0
  const r = clearSteeringKeepingFollowUp({
    getSteeringMessages: () => [],
    clearQueue() {
      clearCalls++
      return { steering: [], followUp: ['f'] }
    },
    async followUp() {},
  })
  check('clearSteeringKeepingFollowUp no-op when steering is empty', r === undefined && clearCalls === 0, String(clearCalls))
}

{
  let followUpCalled = 0
  const r = clearSteeringKeepingFollowUp({
    getSteeringMessages: () => ['s'],
    clearQueue() {
      return { steering: ['s'], followUp: [] }
    },
    async followUp() {
      followUpCalled++
    },
  })
  check('clearSteeringKeepingFollowUp sync undefined when no followUp', r === undefined && followUpCalled === 0, String(followUpCalled))
}

{
  const r = clearSteeringKeepingFollowUp({})
  check('clearSteeringKeepingFollowUp no-op without clearQueue', r === undefined)
}

// real Agent + abortKeepingQueue: stopped steering stays out, followUp survives.
{
  let calls = 0
  const streamFn = async (_model, _ctx, opts) => {
    calls++
    const n = calls
    const signal = opts?.signal
    let resolveResult
    const resultP = new Promise((r) => {
      resolveResult = r
    })
    const partial = { ...assistant('', undefined), content: [{ type: 'text', text: '' }] }
    const gen = (async function* () {
      yield { type: 'start', partial }
      if (n === 1 && !signal.aborted) {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }))
      }
      resolveResult(signal?.aborted ? assistant('', 'aborted') : assistant('done', 'stop'))
      yield { type: 'done' }
    })()
    return { [Symbol.asyncIterator]: () => gen, result: () => resultP }
  }
  const agent = new Agent({
    streamFn,
    initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] },
  })
  const steeringMirror = []
  const followUpMirror = []
  let finish
  const finished = new Promise((r) => {
    finish = r
  })
  const session = {
    agent,
    async prompt(text) {
      try {
        await agent.prompt(text)
        while (agent.hasQueuedMessages()) await agent.continue()
      } finally {
        finish()
      }
    },
    async steer(text) {
      steeringMirror.push(text)
      agent.steer(user(text))
    },
    async followUp(text) {
      followUpMirror.push(text)
      agent.followUp(user(text))
    },
    getSteeringMessages: () => steeringMirror,
    clearQueue() {
      const snap = { steering: [...steeringMirror], followUp: [...followUpMirror] }
      steeringMirror.length = 0
      followUpMirror.length = 0
      agent.clearAllQueues()
      return snap
    },
    async abort() {
      agent.abort()
      await finished
    },
  }

  const run = session.prompt('go')
  await sleep(20)
  await session.steer('S_STOP')
  await session.followUp('F_KEEP')
  const pendingClear = clearSteeringKeepingFollowUp(session)
  check('real Agent stop: pending clear promise when steering+followUp queued', pendingClear instanceof Promise)
  await pendingClear
  await abortKeepingQueue(session)
  await run

  check(
    'real Agent stop: steering dropped, followUp restored after abort',
    steeringMirror.length === 0 && agent.steeringQueue.hasItems() === false && agent.followUpQueue.hasItems() === true && followUpMirror.join(',') === 'F_KEEP',
    JSON.stringify({ steeringMirror, followUpMirror, hasFU: agent.followUpQueue.hasItems() }),
  )
  const stoppedDelivered = agent.state.messages.some((m) => m.role === 'user' && userText(m).includes('S_STOP'))
  check('real Agent stop: stopped steering message never reached transcript', stoppedDelivered === false)

  await agent.prompt('after')
  const delivered = agent.state.messages.filter((m) => m.role === 'user').map(userText)
  check(
    'real Agent stop: subsequent prompt receives preserved followUp but not stopped steering',
    delivered.includes('F_KEEP') && !delivered.some((t) => t.includes('S_STOP')),
    JSON.stringify(delivered),
  )
}

// ── 4. production wiring source checks ──
{
  const agentIpc = readFileSync(join(here, '../agentIpc.ts'), 'utf8')
  const piSrc = readFileSync(join(here, 'piSession.ts'), 'utf8')
  const workerSrc = readFileSync(join(here, 'sandbox/agentWorker.ts'), 'utf8')
  const hostSrc = readFileSync(join(here, 'sandbox/workerHost.ts'), 'utf8')
  const residentSrc = readFileSync(join(here, 'residentSessions.ts'), 'utf8')

  check(
    'agentIpc imports steerResident from residentSessions',
    /import \{[^}]*\bsteerResident\b[^}]*\} from '\.\/agent\/residentSessions'/.test(agentIpc),
  )
  const sgStart = agentIpc.indexOf('async function submitGoal')
  const sgEnd = agentIpc.indexOf('\n  setAgentGoalRunner', sgStart)
  const sgBody = agentIpc.slice(sgStart, sgEnd)
  check('agentIpc submitGoal routes live inproc through steerResident', sgBody.includes('steerResident(sessionId, text)'))
  check('agentIpc submitGoal routes live sandbox through sandboxSteer', sgBody.includes('sandboxSteer(sessionId, text)'))
  check('agentIpc submitGoal no longer calls followUpResident', !sgBody.includes('followUpResident(sessionId, text)'))
  check('agentIpc submitGoal no longer calls sandboxFollowUp', !sgBody.includes('sandboxFollowUp(sessionId, text)'))
  const runSchemaStart = agentIpc.indexOf('export const RunSchema = z.object({')
  const runSchemaEnd = agentIpc.indexOf('\n})', runSchemaStart)
  const runSchemaSrc = runSchemaStart >= 0 && runSchemaEnd > runSchemaStart ? agentIpc.slice(runSchemaStart, runSchemaEnd) : ''
  check('RunSchema accepts fromBusy', runSchemaSrc.includes('fromBusy: z.boolean().optional(),'))

  const hiddenGuards = (sgBody.match(/hiddenUserTurn !== true/g) || []).length
  check('agentIpc submitGoal has a single outer hiddenUserTurn !== true wrapper', hiddenGuards === 1, String(hiddenGuards))
  const outerStart = sgBody.indexOf('if (hiddenUserTurn !== true) {')
  let outerEnd = -1
  if (outerStart >= 0) {
    let depth = 0
    for (let i = sgBody.indexOf('{', outerStart); i < sgBody.length; i++) {
      if (sgBody[i] === '{') depth++
      else if (sgBody[i] === '}') {
        depth--
        if (depth === 0) {
          outerEnd = i
          break
        }
      }
    }
  }
  const outerBlock = outerStart >= 0 && outerEnd > outerStart ? sgBody.slice(outerStart, outerEnd + 1) : ''
  const residentHeader = 'if (!hasMentions && (getResident(sessionId) || inprocLive)) {'
  const sandboxHeader = 'if (!hasMentions && getMainSettings().agentSandbox && sandboxSupported()) {'
  check(
    'agentIpc submitGoal wraps both live steer branches in outer hiddenUserTurn !== true',
    outerBlock.includes(residentHeader) && outerBlock.includes(sandboxHeader),
  )
  check(
    'agentIpc submitGoal preserves verbatim !hasMentions live steer headers',
    sgBody.includes(residentHeader) && sgBody.includes(sandboxHeader),
  )
  check("agentIpc logs route: 'resident.native'", sgBody.includes("route: 'resident.native'"))

  const runHandlerStart = agentIpc.indexOf("ipcMain.handle('agent:run'", sgEnd)
  const runHandlerEnd = agentIpc.indexOf("ipcMain.handle('agent:steer'", runHandlerStart)
  const runHandlerSrc =
    runHandlerStart >= 0 && runHandlerEnd > runHandlerStart ? agentIpc.slice(runHandlerStart, runHandlerEnd) : ''
  const fromBusyHandlerGuard = `if (fromBusy === true) {
      if (skipDrain.has(sessionId)) {
        return { ok: false, message: 'cancelled' }
      }
      return submitGoal(`
  check(
    'agentIpc agent:run gates fromBusy against skipDrain before calling submitGoal',
    runHandlerSrc.includes(fromBusyHandlerGuard),
  )
  check(
    'agentIpc submitGoal re-checks skipDrain after acquiring submitChains for fromBusy',
    sgBody.includes("if (fromBusy === true && skipDrain.has(sessionId)) return { ok: false, message: 'cancelled' }"),
  )
  const residentIdx = sgBody.indexOf(residentHeader)
  const sandboxIdx = sgBody.indexOf(sandboxHeader)
  const residentSlice = residentIdx >= 0 && sandboxIdx > residentIdx ? sgBody.slice(residentIdx, sandboxIdx) : ''
  const sandboxSlice = sandboxIdx >= 0 ? sgBody.slice(sandboxIdx) : ''
  const cancelledReturn = "if (skipDrain.has(sessionId)) {\n        return { ok: false, message: 'cancelled' }\n      }"
  check(
    'agentIpc resident steer loop breaks immediately and returns cancelled on Stop',
    residentSlice.includes('if (skipDrain.has(sessionId)) break') && residentSlice.includes(cancelledReturn),
  )
  check(
    'agentIpc sandbox steer loop breaks immediately and returns cancelled on Stop',
    sandboxSlice.includes('!skipDrain.has(sessionId) &&') &&
      sandboxSlice.includes('if (skipDrain.has(sessionId)) break') &&
      sandboxSlice.includes(cancelledReturn),
  )

  check('piSession sets steeringMode: all', piSrc.includes("steeringMode: 'all'"))
  check('piSession clears steering on abort', piSrc.includes('clearSteeringKeepingFollowUp(session)'))
  check('piSession still uses abortKeepingQueue(session)', piSrc.includes('abortKeepingQueue(session)') && !piSrc.includes('void session.abort()'))

  check('agentWorker sets steeringMode: all', workerSrc.includes("steeringMode: 'all'"))
  check('agentWorker clears steering on abort', workerSrc.includes('clearSteeringKeepingFollowUp(activeSession)'))
  check(
    'agentWorker still uses abortKeepingQueue(activeSession)',
    workerSrc.includes('abortKeepingQueue(activeSession)') && !workerSrc.includes('void activeSession?.abort()'),
  )
  const fwdStart = workerSrc.indexOf('function attachResidentForwarder')
  const fwdEnd = workerSrc.indexOf('// ─── globals', fwdStart)
  const fwd = workerSrc.slice(fwdStart, fwdEnd)
  check(
    'agentWorker turn counter does not bump on turn_start',
    !/if \(e\.type === 'turn_start'\)\s*\{[^}]*workerBumpTurn/.test(fwd),
  )
  check(
    'agentWorker bumps turn on user message_end before workerCurrentTurnId',
    /message_end[\s\S]*?role === 'user'[\s\S]*?workerBumpTurn\(activeSessionId, activeRunId\)[\s\S]*?workerCurrentTurnId\(activeSessionId, activeRunId\)/.test(fwd),
  )
  const steerBranch = workerSrc.slice(workerSrc.indexOf("msg.type === 'steer'"), workerSrc.indexOf("msg.type === 'followUp'"))
  check(
    'agentWorker steer branch gates capacity with reason full and stays lock-free',
    steerBranch.includes('pendingMessageCount >= QUEUE_MAX') && steerBranch.includes("reason: 'full'") && !steerBranch.includes('withWorkerQueueLock'),
  )

  check('workerHost exports sandboxSteer', /export async function sandboxSteer\(/.test(hostSrc))
  const residentFullSites = (residentSrc.match(/会话排队已满/g) || []).length
  check('residentSessions has a single queue-full literal site', residentFullSites === 1, String(residentFullSites))
}

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
