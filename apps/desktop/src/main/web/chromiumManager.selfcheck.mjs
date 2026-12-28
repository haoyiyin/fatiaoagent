/**
 * Run: node --import tsx apps/desktop/src/main/web/chromiumManager.selfcheck.mjs
 *
 * Deterministic pure-node test of the lazy Chromium supervisor: binary discovery,
 * no spawn before first use, CDP request/response + session event routing,
 * per-partition browser-context reuse/dispose, and idle auto-reap + relaunch.
 * Negative control: FATIAO_CHROMIUM_SELFCHECK_NEGCTL=1 flips the lazy-start
 * assertion so the gate turns red if the check is decorative.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChromiumManager, findChromiumBinary } from './chromiumManager.ts'

const NEGCTL = process.env.FATIAO_CHROMIUM_SELFCHECK_NEGCTL === '1'
let checks = 0
function check(cond, label) {
  checks++
  assert.ok(cond, label)
}

function makeHarness() {
  const state = {
    spawned: [],
    sockets: [],
    calls: [],
    nextContext: 1,
    nextTarget: 1,
    nextSession: 1,
    intercept: null,
  }
  class FakeChild extends EventEmitter {
    constructor(command, args) {
      super()
      this.pid = 4000 + state.spawned.length
      this.command = command
      this.args = args
      this.exitCode = null
      this.signalCode = null
      this.killed = false
      this.killSignals = []
      this.stderr = new EventEmitter()
      this.stdout = new EventEmitter()
      setImmediate(() => {
        this.stderr.emit(
          'data',
          Buffer.from('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake-id\n'),
        )
      })
    }
    kill(signal = 'SIGTERM') {
      this.killSignals.push(signal)
      this.killed = true
      return true
    }
  }
  class FakeWs extends EventEmitter {
    constructor(url) {
      super()
      this.url = url
      this.readyState = 0
      this.sent = []
      setImmediate(() => {
        this.readyState = 1
        this.emit('open')
      })
    }
    send(data, cb) {
      const msg = JSON.parse(String(data))
      this.sent.push(msg)
      state.calls.push(msg)
      const respond = (result) => {
        this.emit('message', Buffer.from(JSON.stringify({ id: msg.id, result })))
      }
      const fail = (message, code) => {
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              id: msg.id,
              error: { message, ...(code !== undefined ? { code } : {}) },
            }),
          ),
        )
      }
      const done = () => {
        if (typeof cb === 'function') setImmediate(() => cb())
      }
      if (typeof state.intercept === 'function') {
        if (state.intercept(msg, { respond, fail, done, socket: this }) === true) return
      }
      let result = {}
      if (msg.method === 'Target.createBrowserContext') {
        result = { browserContextId: `ctx-${state.nextContext++}` }
      } else if (msg.method === 'Target.createTarget') {
        result = { targetId: `target-${state.nextTarget++}` }
      } else if (msg.method === 'Target.attachToTarget') {
        result = { sessionId: `session-${state.nextSession++}` }
      } else if (msg.method === 'Runtime.evaluate') {
        result = { result: { type: 'number', value: 2 } }
      } else if (msg.method === 'Page.getNavigationHistory') {
        result = { currentIndex: 0, entries: [{ id: 1, url: 'about:blank' }] }
      } else if (msg.method === 'Target.createBrowserContext' ) {
        result = { browserContextId: `ctx-${state.nextContext++}` }
      }
      respond(result)
      done()
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      setImmediate(() => this.emit('close'))
    }
    emitEvent(method, params, sessionId) {
      this.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        ),
      )
    }
  }
  const spawnFn = (command, args) => {
    const child = new FakeChild(command, args)
    state.spawned.push(child)
    return child
  }
  const wsFactory = (url) => {
    const ws = new FakeWs(url)
    state.sockets.push(ws)
    return ws
  }
  return { state, spawnFn, wsFactory }
}

async function pollUntil(predicate, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-chromium-selfcheck-'))
const fakeBin = join(root, 'fake-chromium')
writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')
chmodSync(fakeBin, 0o755)
const oldChromiumPath = process.env.FATIAO_CHROMIUM_PATH
const oldChromePath = process.env.CHROME_PATH
const oldNoSandbox = process.env.FATIAO_CHROMIUM_NO_SANDBOX

try {
  // ── binary discovery ─────────────────────────────────────────────────────
  check(findChromiumBinary(fakeBin) === fakeBin, 'explicit override resolves existing binary')
  process.env.FATIAO_CHROMIUM_PATH = fakeBin
  check(findChromiumBinary() === fakeBin, 'FATIAO_CHROMIUM_PATH is consulted')
  delete process.env.FATIAO_CHROMIUM_PATH
  process.env.CHROME_PATH = fakeBin
  check(findChromiumBinary() === fakeBin, 'CHROME_PATH is consulted')
  delete process.env.CHROME_PATH

  const { state, spawnFn, wsFactory } = makeHarness()
  const manager = new ChromiumManager({
    binaryPath: fakeBin,
    idleMs: 70,
    spawnFn,
    wsFactory,
    startupTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  })

  // ── lazy start ───────────────────────────────────────────────────────────
  check(
    (state.spawned.length === 0) !== NEGCTL,
    'constructing ChromiumManager does not spawn Chromium',
  )
  check(!manager.getStatus().running, 'status is not running before first use')
  check(manager.getStatus().binaryPath === fakeBin, 'status reports resolved binary path')

  await manager.ensureConnected()
  check(state.spawned.length === 1, 'first ensureConnected spawns exactly once')
  check(manager.getStatus().running, 'status running after connect')
  check(manager.getStatus().pid === state.spawned[0].pid, 'status reports spawned pid')
  const args = state.spawned[0].args
  for (const flag of [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
  ]) {
    check(args.includes(flag), `launch args include ${flag}`)
  }
  check(
    args.some((a) => a.startsWith('--user-data-dir=')),
    'launch args include a temp user-data-dir',
  )
  check(
    process.getuid?.() === 0 || process.env.FATIAO_CHROMIUM_NO_SANDBOX !== '0'
      ? args.includes('--no-sandbox')
      : true,
    '--no-sandbox added for root / container-friendly default',
  )
  const tempUserDataDir = args.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
  check(existsSync(tempUserDataDir), 'temp user-data-dir exists while running')

  // ── CDP send + session event routing ─────────────────────────────────────
  const ctxA1 = await manager.getOrCreateBrowserContext('bot-a')
  const ctxA2 = await manager.getOrCreateBrowserContext('bot-a')
  check(ctxA1 === ctxA2 && typeof ctxA1 === 'string', 'same partition reuses browser context id')
  const createCtxCalls = state.calls.filter((c) => c.method === 'Target.createBrowserContext')
  check(createCtxCalls.length === 1, 'Target.createBrowserContext called once for reused partition')
  check(createCtxCalls[0].params.disposeOnDetach === true, 'browser context uses disposeOnDetach')
  const ctxB = await manager.getOrCreateBrowserContext('bot-b')
  check(ctxB !== ctxA1, 'different partitions get distinct browser contexts')

  const target = await manager.createPageTarget({ partition: 'bot-a', width: 1024, height: 768 })
  check(Boolean(target.targetId && target.sessionId), 'createPageTarget returns ids')
  check(target.browserContextId === ctxA1, 'page target belongs to partition browser context')
  check(manager.getStatus().activeTargets === 1, 'active target count is 1')
  for (const method of [
    'Page.enable',
    'Runtime.enable',
    'Network.enable',
    'Emulation.setDeviceMetricsOverride',
  ]) {
    check(
      state.calls.some((c) => c.method === method && c.sessionId === target.sessionId),
      `${method} was enabled on the target session`,
    )
  }
  const metrics = state.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')
  check(metrics.params.width === 1024 && metrics.params.height === 768, 'viewport metrics forwarded')

  const evalRes = await manager.send(
    'Runtime.evaluate',
    { expression: '1+1', returnByValue: true },
    target.sessionId,
  )
  check(evalRes.result.value === 2, 'send resolves CDP response for session command')

  const events = []
  const unsubscribe = manager.onEvent(target.sessionId, (method, params) => {
    events.push({ method, params })
  })
  const browserEvents = []
  const unsubscribeBrowser = manager.onEvent(null, (method, params) => {
    browserEvents.push({ method, params })
  })
  state.sockets[0].emitEvent('Page.loadEventFired', { timestamp: 123 }, target.sessionId)
  state.sockets[0].emitEvent('Target.targetDestroyed', { targetId: 'other' }, null)
  check(events.length === 1 && events[0].method === 'Page.loadEventFired', 'session event routed by sessionId')
  check(events[0].params.timestamp === 123, 'event params preserved')
  check(browserEvents.length === 1 && browserEvents[0].method === 'Target.targetDestroyed', 'browser-level event routed to null listeners')
  unsubscribe()
  unsubscribeBrowser()
  state.sockets[0].emitEvent('Page.loadEventFired', {}, target.sessionId)
  check(events.length === 1, 'unsubscribe stops event delivery')

  // ── dispose browser context + close target ───────────────────────────────
  await manager.disposeBrowserContext('bot-b')
  check(
    state.calls.some(
      (c) => c.method === 'Target.disposeBrowserContext' && c.params.browserContextId === ctxB,
    ),
    'disposeBrowserContext calls CDP dispose',
  )
  const ctxB2 = await manager.getOrCreateBrowserContext('bot-b')
  check(ctxB2 !== ctxB, 'disposed partition recreates a new browser context')

  await manager.closePageTarget(target.targetId)
  check(manager.getStatus().activeTargets === 0, 'closing page target decrements active count')

  // ── idle auto-reap ───────────────────────────────────────────────────────
  await pollUntil(() => !manager.getStatus().running && manager.getStatus().pid === null, 2000, 'idle reap')
  check(state.spawned[0].killSignals.includes('SIGTERM'), 'idle reap SIGTERMs Chromium')
  check(!existsSync(tempUserDataDir), 'idle reap cleans temp user-data-dir')

  // ── clean re-launch after reap ───────────────────────────────────────────
  const target2 = await manager.createPageTarget({ partition: 'bot-a' })
  check(state.spawned.length === 2, 'next request after reap relaunches Chromium')
  check(manager.getStatus().running && manager.getStatus().pid === state.spawned[1].pid, 're-launched process is tracked')
  check(manager.getStatus().activeTargets === 1, 're-launched target counted')
  await manager.closePageTarget(target2.targetId)
  await manager.shutdown()
  check(!manager.getStatus().running, 'shutdown stops Chromium')
  check(state.spawned[1].killSignals.includes('SIGTERM'), 'shutdown kills launcher child')
  await manager.shutdown()
  check(!manager.getStatus().running, 'shutdown is idempotent')

  // ── warm create rejection re-arms idle, reaps, and relaunches ────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    check(h.state.spawned.length === 1, 'warm manager spawns one child')
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createTarget') {
        ctl.fail('synthetic warm create failure', -32000)
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(() => m.createPageTarget(), /synthetic warm create failure/)
    h.state.intercept = null
    check(m.getStatus().activeTargets === 0, 'warm create rejection registers no target')
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'warm create rejection idle reap',
    )
    check(
      h.state.spawned[0].killSignals.includes('SIGTERM'),
      'warm create rejection arms idle timer and reaps child',
    )
    const relaunched = await m.createPageTarget()
    check(h.state.spawned.length === 2, 'next create after failed warm reap relaunches Chromium')
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[1].pid,
      'relaunched child after failed warm create is tracked',
    )
    check(m.getStatus().activeTargets === 1, 'relaunched target after failed warm create counts')
    await m.closePageTarget(relaunched.targetId)
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'relaunched child idle reap',
    )
    check(h.state.spawned[1].killSignals.includes('SIGTERM'), 'relaunched child is reaped on idle')
    await m.shutdown()
  }

  // ── attach and setup failures clean targets and re-arm idle ──────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.attachToTarget') {
        ctl.fail('synthetic attach failure', -32000)
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(() => m.createPageTarget(), /synthetic attach failure/)
    h.state.intercept = null
    check(m.getStatus().activeTargets === 0, 'attach failure leaves zero active targets')
    check(
      h.state.calls.some((c) => c.method === 'Target.closeTarget'),
      'attach failure closes created target',
    )
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'attach failure idle reap',
    )
    check(
      h.state.spawned[0].killSignals.includes('SIGTERM'),
      'attach failure arms idle timer and reaps child',
    )

    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Page.enable') {
        ctl.fail('synthetic setup failure', -32000)
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(() => m.createPageTarget(), /synthetic setup failure/)
    h.state.intercept = null
    check(h.state.spawned.length === 2, 'setup failure test relaunches Chromium')
    check(m.getStatus().activeTargets === 0, 'setup failure leaves zero active targets')
    check(
      h.state.calls.filter((c) => c.method === 'Target.closeTarget').length >= 2,
      'setup failure closes created target',
    )
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'setup failure idle reap',
    )
    check(
      h.state.spawned[1].killSignals.includes('SIGTERM'),
      'setup failure arms idle timer and reaps child',
    )
    await m.shutdown()
  }

  // ── delayed create past idle (startup timer + close) ─────────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    let releaseCreate = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createTarget') {
        releaseCreate = () => {
          ctl.respond({ targetId: 'delayed-target' })
          ctl.done()
        }
        return true
      }
      return false
    }
    const creating = m.createPageTarget()
    await pollUntil(() => releaseCreate !== null, 2000, 'delayed createTarget request')
    await new Promise((r) => setTimeout(r, 180))
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[0].pid,
      'startup idle timer does not reap during slow creation',
    )
    check(m.getStatus().activeTargets === 0, 'slow creation is not active before response')
    releaseCreate()
    const delayed = await creating
    h.state.intercept = null
    check(delayed.targetId === 'delayed-target', 'delayed creation resolves with target')
    check(m.getStatus().activeTargets === 1, 'delayed creation becomes active target')
    await m.closePageTarget(delayed.targetId)
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'delayed create idle reap',
    )
    await m.shutdown()
  }
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    const first = await m.createPageTarget()
    let releaseSibling = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createTarget') {
        releaseSibling = () => {
          ctl.respond({ targetId: 'slow-sibling' })
          ctl.done()
        }
        return true
      }
      return false
    }
    const slow = m.createPageTarget()
    await pollUntil(() => releaseSibling !== null, 2000, 'slow sibling createTarget request')
    await m.closePageTarget(first.targetId)
    await new Promise((r) => setTimeout(r, 180))
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[0].pid,
      'closing last page does not reap during slow creation',
    )
    releaseSibling()
    const slowTarget = await slow
    h.state.intercept = null
    check(m.getStatus().activeTargets === 1, 'slow creation survives close of last page')
    await m.closePageTarget(slowTarget.targetId)
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'slow sibling close idle reap',
    )
    await m.shutdown()
  }

  // ── good target survives failed sibling ──────────────────────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    const good = await m.createPageTarget()
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Network.enable') {
        ctl.fail('synthetic sibling setup failure', -32000)
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(() => m.createPageTarget(), /synthetic sibling setup failure/)
    h.state.intercept = null
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[0].pid,
      'good target keeps child alive after sibling failure',
    )
    check(m.getStatus().activeTargets === 1, 'good target survives failed sibling')
    const evalRes = await m.send(
      'Runtime.evaluate',
      { expression: '1+1', returnByValue: true },
      good.sessionId,
    )
    check(evalRes.result.value === 2, 'good target remains usable after sibling failure')
    await new Promise((r) => setTimeout(r, 180))
    check(
      m.getStatus().running && m.getStatus().activeTargets === 1,
      'child is not idle-reaped while good target active',
    )
    await m.closePageTarget(good.targetId)
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'good target idle reap',
    )
    await m.shutdown()
  }

  // ── failed parallel creation does not reap slow sibling creation ────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    let createCalls = 0
    let releaseSecond = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createTarget') {
        createCalls++
        if (createCalls === 1) {
          ctl.fail('synthetic parallel first failure', -32000)
          ctl.done()
          return true
        }
        releaseSecond = () => {
          ctl.respond({ targetId: 'parallel-second' })
          ctl.done()
        }
        return true
      }
      return false
    }
    const first = m.createPageTarget()
    const second = m.createPageTarget()
    await assert.rejects(() => first, /synthetic parallel first failure/)
    await pollUntil(() => releaseSecond !== null, 2000, 'second parallel createTarget request')
    await new Promise((r) => setTimeout(r, 180))
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[0].pid,
      'failed parallel creation does not reap slow sibling creation',
    )
    releaseSecond()
    const secondTarget = await second
    h.state.intercept = null
    check(m.getStatus().activeTargets === 1, 'slow parallel creation succeeds after sibling failure')
    await m.closePageTarget(secondTarget.targetId)
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'parallel creation idle reap',
    )
    await m.shutdown()
  }

  // ── shutdown during slow creation + relaunch stays safe ──────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    let releaseStale = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createTarget') {
        releaseStale = () => {
          ctl.respond({ targetId: 'stale-target' })
          ctl.done()
        }
        return true
      }
      return false
    }
    const stale = m.createPageTarget()
    await pollUntil(() => releaseStale !== null, 2000, 'stale createTarget request')
    await m.shutdown()
    await assert.rejects(() => stale, /Chromium shutdown|Chromium torn down|not open/)
    h.state.intercept = null
    const fresh = await m.createPageTarget()
    check(h.state.spawned.length === 2, 'relaunch after slow-create shutdown spawns new child')
    check(
      m.getStatus().running && m.getStatus().pid === h.state.spawned[1].pid,
      'relaunched child is tracked after slow-create shutdown',
    )
    check(m.getStatus().activeTargets === 1, 'relaunched target is active after slow-create shutdown')
    await m.closePageTarget(fresh.targetId)
    await m.shutdown()
  }

  // ── shutdown during partitioned context creation does not reconnect/cache ──
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    const creating = m.createPageTarget({ partition: 'shutdown-race' })
    queueMicrotask(() => {
      void m.shutdown()
    })
    await assert.rejects(
      () => creating,
      /Chromium connection changed|Chromium shutdown|not open/,
    )
    check(
      h.state.spawned.length === 1 && !m.getStatus().running,
      'shutdown during partitioned context creation does not relaunch Chromium',
    )
    const fresh = await m.getOrCreateBrowserContext('shutdown-race')
    check(
      h.state.spawned.length === 2 && m.getStatus().running,
      'standalone getOrCreateBrowserContext lazily relaunches after shutdown race',
    )
    check(
      typeof fresh === 'string' && fresh !== 'ctx-1',
      'next launch gets a new valid browser context after shutdown race',
    )
    await m.shutdown()
  }

  // ── socket loss before context caching does not insert stale context ─────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    await m.ensureConnected()
    let staleContextId = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        staleContextId = 'ctx-stale'
        ctl.respond({ browserContextId: staleContextId })
        ctl.done()
        ctl.socket.emit('close')
        return true
      }
      return false
    }
    await assert.rejects(
      () => m.createPageTarget({ partition: 'socket-loss-race' }),
      /Chromium connection changed|Chromium CDP connection closed|not open/,
    )
    h.state.intercept = null
    check(
      h.state.spawned.length === 1 && !m.getStatus().running,
      'socket loss during partitioned context creation leaves browser stopped',
    )
    const fresh = await m.getOrCreateBrowserContext('socket-loss-race')
    check(
      h.state.spawned.length === 2 && m.getStatus().running,
      'standalone getOrCreateBrowserContext lazily relaunches after socket loss race',
    )
    check(
      typeof fresh === 'string' && fresh !== staleContextId,
      'socket-loss response context is not cached for next launch',
    )
    check(
      h.state.spawned[0].killSignals.includes('SIGTERM'),
      'socket loss during partitioned context creation kills launcher child',
    )
    await m.shutdown()
  }

  // ── concurrent cold opens share one context per partition ────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 80,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    const [a1, a2, a3] = await Promise.all([
      m.createPageTarget({ partition: 'a' }),
      m.createPageTarget({ partition: 'a' }),
      m.createPageTarget({ partition: 'a' }),
    ])
    const a4 = await m.createPageTarget({ partition: 'a' })
    const b1 = await m.createPageTarget({ partition: 'b' })
    check(
      h.state.calls.filter((c) => c.method === 'Target.createBrowserContext').length === 2,
      'concurrent cold opens create exactly one context for A and one for B',
    )
    const aContextIds = new Set([a1, a2, a3, a4].map((t) => t.browserContextId))
    check(
      aContextIds.size === 1 && !aContextIds.has(undefined),
      'all four A page targets share one browser context',
    )
    check(
      Boolean(b1.browserContextId) && !aContextIds.has(b1.browserContextId),
      'partition B gets a distinct browser context',
    )
    const aContextId = a1.browserContextId
    await m.disposeBrowserContext('a')
    check(
      h.state.calls.some(
        (c) =>
          c.method === 'Target.disposeBrowserContext' &&
          c.params.browserContextId === aContextId,
      ),
      'disposeBrowserContext disposes the shared A context',
    )
    check(
      m.getStatus().activeTargets === 1,
      'disposing A leaves only the B target active',
    )
    const evalB = await m.send(
      'Runtime.evaluate',
      { expression: '1+1', returnByValue: true },
      b1.sessionId,
    )
    check(evalB.result.value === 2, 'B target stays usable after A disposal')
    await m.closePageTarget(b1.targetId)
    check(m.getStatus().activeTargets === 0, 'closing B after A disposal leaves zero targets')
    await pollUntil(
      () => !m.getStatus().running && m.getStatus().pid === null,
      2000,
      'final reap after A disposal and B close',
    )
    check(
      h.state.spawned[0].killSignals.includes('SIGTERM'),
      'final reap SIGTERMs Chromium after A disposal and B close',
    )
    await m.shutdown()
  }

  // ── mixed public calls join the same context flight ──────────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 500,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    let releaseContext = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        releaseContext = () => {
          ctl.respond({ browserContextId: 'shared-mixed-ctx' })
          ctl.done()
        }
        return true
      }
      return false
    }
    const contextPromise = m.getOrCreateBrowserContext('mix')
    const targetPromise = m.createPageTarget({ partition: 'mix' })
    await pollUntil(() => releaseContext !== null, 2000, 'mixed pending context request')
    check(
      h.state.calls.filter((c) => c.method === 'Target.createBrowserContext').length === 1,
      'mixed public calls join one in-flight browser context creation',
    )
    releaseContext()
    const [contextId, mixedTarget] = await Promise.all([contextPromise, targetPromise])
    h.state.intercept = null
    check(
      contextId === 'shared-mixed-ctx' && mixedTarget.browserContextId === contextId,
      'mixed public calls receive the same browser context',
    )
    await m.closePageTarget(mixedTarget.targetId)
    await m.shutdown()
  }

  // ── failed context creation retries cleanly ──────────────────────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 500,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    let failOnce = true
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext' && failOnce) {
        failOnce = false
        ctl.fail('synthetic context failure', -32000)
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(
      () => m.getOrCreateBrowserContext('retry-p'),
      /synthetic context failure/,
    )
    const retryContext = await m.getOrCreateBrowserContext('retry-p')
    check(typeof retryContext === 'string', 'failed context creation does not poison retry')
    const retryTarget = await m.createPageTarget({ partition: 'retry-p' })
    check(
      retryTarget.browserContextId === retryContext,
      'retry context is reused by the next page target',
    )
    h.state.intercept = null
    await m.closePageTarget(retryTarget.targetId)
    await m.shutdown()
  }

  // ── stale failed flight cannot remove the replacement flight ────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 500,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    const requests = []
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        requests.push(ctl)
        return true
      }
      return false
    }
    const oldCall = m.getOrCreateBrowserContext('flight-swap')
    await pollUntil(() => requests.length === 1, 2000, 'first context flight request')
    await m.disposeBrowserContext('flight-swap')
    const newCall = m.getOrCreateBrowserContext('flight-swap')
    await pollUntil(() => requests.length === 2, 2000, 'second context flight request after dispose')
    requests[0].fail('synthetic stale context failure', -32000)
    requests[0].done()
    await assert.rejects(() => oldCall, /synthetic stale context failure/)
    const joinedCall = m.getOrCreateBrowserContext('flight-swap')
    await new Promise((r) => setImmediate(r))
    check(
      requests.length === 2,
      'stale failed flight does not remove the new in-flight context',
    )
    requests[1].respond({ browserContextId: 'new-flight-ctx' })
    requests[1].done()
    const [newContext, joinedContext] = await Promise.all([newCall, joinedCall])
    check(
      newContext === 'new-flight-ctx' && joinedContext === newContext,
      'new flight resolves all callers after stale failure',
    )
    h.state.intercept = null
    await m.shutdown()
  }

  // ── disposal while awaiting a context releases the late context ─────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 500,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    let pending = null
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        pending = ctl
        return true
      }
      return false
    }
    const creating = m.createPageTarget({ partition: 'pending-dispose' })
    await pollUntil(() => pending !== null, 2000, 'pending context creation for disposal')
    const originalSocket = h.state.sockets[0]
    await m.disposeBrowserContext('pending-dispose')
    check(
      h.state.calls.filter((c) => c.method === 'Target.disposeBrowserContext').length === 0,
      'disposing a pending partition does not dispose an unknown context id',
    )
    pending.respond({ browserContextId: 'late-ctx' })
    pending.done()
    await assert.rejects(() => creating, /disposed during creation/)
    check(
      h.state.spawned.length === 1 && h.state.sockets.length === 1,
      'late context release does not relaunch or reconnect Chromium',
    )
    check(
      originalSocket.sent.some(
        (c) =>
          c.method === 'Target.disposeBrowserContext' &&
          c.params.browserContextId === 'late-ctx',
      ),
      'late context is disposed on the original connection',
    )
    check(m.getStatus().activeTargets === 0, 'late context is not used for a page target')
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        ctl.respond({ browserContextId: 'fresh-ctx' })
        ctl.done()
        return true
      }
      return false
    }
    const fresh = await m.createPageTarget({ partition: 'pending-dispose' })
    check(
      fresh.browserContextId === 'fresh-ctx',
      'retry after pending disposal succeeds with a fresh context',
    )
    check(
      h.state.calls.filter((c) => c.method === 'Target.createBrowserContext').length === 2,
      'retry after pending disposal creates a new context instead of reusing late one',
    )
    check(
      !originalSocket.sent.some(
        (c) => c.method === 'Target.createTarget' && c.params.browserContextId === 'late-ctx',
      ),
      'no target is created in the disposed late context',
    )
    h.state.intercept = null
    await m.closePageTarget(fresh.targetId)
    await m.shutdown()
  }

  // ── missing partition context id never falls back to default ────────────
  {
    const h = makeHarness()
    const m = new ChromiumManager({
      binaryPath: fakeBin,
      idleMs: 500,
      spawnFn: h.spawnFn,
      wsFactory: h.wsFactory,
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    })
    h.state.intercept = (msg, ctl) => {
      if (msg.method === 'Target.createBrowserContext') {
        ctl.respond({})
        ctl.done()
        return true
      }
      return false
    }
    await assert.rejects(
      () => m.createPageTarget({ partition: 'no-id' }),
      /browser context id missing/,
    )
    check(
      h.state.calls.filter((c) => c.method === 'Target.createTarget').length === 0,
      'missing partition context id never creates a default-context target',
    )
    h.state.intercept = null
    await m.shutdown()
  }

  console.log(`chromiumManager.selfcheck: ${checks} checks passed`)
} finally {
  if (oldChromiumPath === undefined) delete process.env.FATIAO_CHROMIUM_PATH
  else process.env.FATIAO_CHROMIUM_PATH = oldChromiumPath
  if (oldChromePath === undefined) delete process.env.CHROME_PATH
  else process.env.CHROME_PATH = oldChromePath
  if (oldNoSandbox === undefined) delete process.env.FATIAO_CHROMIUM_NO_SANDBOX
  else process.env.FATIAO_CHROMIUM_NO_SANDBOX = oldNoSandbox
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
