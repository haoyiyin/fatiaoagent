#!/usr/bin/env node
// bots/botMemoryPanelSchedule.selfcheck.mjs — QA gate for the per-bot
// auto-consolidation schedule controls while a debounced time edit is pending.
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/botMemoryPanelSchedule.selfcheck.mjs
//
// Why: the native time input debounces persistence by 500ms. Three user-impact
// races used to lose or revert a pending edit:
//   1. a previous save response landing while a newer edit is still pending
//      overwrote the input text (blurring then dropped the newer time);
//   2. unmounting/tab-switching before the timer fired cleared the timeout and
//      silently discarded the new time;
//   3. toggling the enable switch while a time edit was pending cleared the
//      timer and sent only `enabled`, dropping the new time.
// This drives the real BotMemoryPanel with linkedom + react-dom + antd and
// deterministic 500ms timers; the negative control (old component) must fail.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(here, '..')
const repoRoot = join(rendererRoot, '..', '..', '..', '..', '..')
const nm = join(repoRoot, 'node_modules')
const PANEL_PATH = join(here, 'BotMemoryPanel.tsx')
const MUT = process.env.FATIAO_BOTMEMORY_SCHED_MUT ?? ''

if (!process.execArgv.some((a) => a.includes('tsx'))) {
  console.error('run with: node --import tsx apps/desktop/src/renderer/src/bots/botMemoryPanelSchedule.selfcheck.mjs')
  process.exit(1)
}

const { parseHTML } = await import(pathToFileURL(join(nm, 'linkedom/cjs/index.js')).href)
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
globalThis.window = window
globalThis.document = document
try {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true })
} catch {
  /* node 22+ getter-only navigator */
}
window.location = { protocol: 'file:', href: 'file:///selfcheck', hostname: 'selfcheck' }
globalThis.location = window.location
globalThis.getComputedStyle =
  window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})
window.requestAnimationFrame = globalThis.requestAnimationFrame
for (const key of [
  'ShadowRoot', 'DocumentFragment', 'Document', 'HTMLElement', 'Element', 'Node',
  'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSpanElement', 'HTMLDivElement',
  'HTMLButtonElement', 'HTMLSelectElement', 'SVGElement', 'MutationObserver',
  'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Event', 'FocusEvent', 'CSSStyleSheet',
  'NodeList', 'HTMLCollection', 'HTMLTemplateElement', 'DOMParser', 'XMLSerializer',
  'Image', 'HTMLIFrameElement',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} }
window.localStorage = globalThis.localStorage

const realSetTimeout = globalThis.setTimeout.bind(globalThis)
const realClearTimeout = globalThis.clearTimeout.bind(globalThis)
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms))
async function waitFor(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout
  for (;;) {
    let ok = false
    try {
      ok = !!predicate()
    } catch {
      ok = false
    }
    if (ok) return true
    if (Date.now() >= deadline) return false
    await sleep(10)
  }
}

/** Capture 500ms debounce timers without waiting; everything else stays real. */
async function withFake500(fn) {
  const queued = []
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (ms === 500) {
      const token = { fn: () => cb(...args), handle: null, cleared: false }
      token.handle = realSetTimeout(() => {}, 3_600_000)
      queued.push(token)
      return token.handle
    }
    return realSetTimeout(cb, ms, ...args)
  }
  globalThis.clearTimeout = (handle) => {
    for (const token of queued) if (token.handle === handle) token.cleared = true
    realClearTimeout(handle)
  }
  try {
    await fn()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
  return queued
}
async function fireQueued(token) {
  if (!token || token.cleared) return false
  realClearTimeout(token.handle)
  await TestUtils.act(async () => {
    token.fn()
  })
  return true
}

const React = await import('react')
globalThis.React = React
const { createRoot } = await import('react-dom/client')
const TestUtils = await import('react-dom/test-utils')
const { App: AntApp } = await import('antd')

// Optional negative control: render a copy with the pending-edit guards removed.
let panelHref = pathToFileURL(PANEL_PATH).href
let mutPath = null
if (MUT) {
  const src = readFileSync(PANEL_PATH, 'utf8')
  let mutated = src
  if (MUT === 'stale-response') {
    mutated = mutated.replaceAll(
      'if (pendingScheduleTimeRef.current === null) setScheduleTime(nextDailyAt)',
      'setScheduleTime(nextDailyAt)',
    )
  } else if (MUT === 'no-flush') {
    mutated = mutated.replace(
      "      const pending = pendingScheduleTimeRef.current\n" +
        "      pendingScheduleTimeRef.current = null\n" +
        "      if (scheduleTimerRef.current !== null) {\n" +
        "        clearTimeout(scheduleTimerRef.current)\n" +
        "        scheduleTimerRef.current = null\n" +
        "      }\n" +
        "      if (\n" +
        "        pending !== null &&\n" +
        "        /^([01]\\d|2[0-3]):[0-5]\\d$/.test(pending) &&\n" +
        "        pending !== persistedScheduleRef.current.dailyAt\n" +
        "      ) {\n" +
        "        try {\n" +
        "          void Promise.resolve(\n" +
        "            window.api.bots.memoryConsolidationScheduleSet(botId, { dailyAt: pending }),\n" +
        "          ).catch(() => {})\n" +
        "        } catch {\n" +
        "          /* best-effort flush: the panel may already be torn down */\n" +
        "        }\n" +
        "      }\n",
      "      pendingScheduleTimeRef.current = null\n" +
        "      if (scheduleTimerRef.current !== null) {\n" +
        "        clearTimeout(scheduleTimerRef.current)\n" +
        "        scheduleTimerRef.current = null\n" +
        "      }\n",
    )
  } else if (MUT === 'switch-only') {
    mutated = mutated.replace(
      'if (next.dailyAt !== undefined) void updateSchedule(next)\n                else void updateSchedule({ enabled: checked })',
      'void updateSchedule({ enabled: checked })',
    )
  }
  assert.notEqual(mutated, src, `mutation ${MUT} did not change BotMemoryPanel.tsx`)
  mutPath = join(here, `BotMemoryPanel.mut-${process.pid}.tsx`)
  writeFileSync(mutPath, mutated)
  panelHref = pathToFileURL(mutPath).href
}

const panelModule = await import(panelHref)
const BotMemoryPanel = panelModule.BotMemoryPanel
const container = document.getElementById('root')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function makeApi(initial) {
  const state = {
    schedule: { ...initial },
    calls: [],
    held: null,
  }
  const api = {
    bots: {
      memoryList: async () => ({ ok: true, value: { entries: [], counts: {} } }),
      memoryConsolidationStatus: async () => ({
        ok: true,
        value: {
          botId: 'bot_a',
          schedule: { ...state.schedule },
          lastRun: null,
          recentRuns: [],
          pendingSuggestions: [],
          pendingSuggestionCount: 0,
          consolidationLogTail: '',
          stats: {},
        },
      }),
      memoryConsolidationScheduleSet: async (botId, patch) => {
        state.calls.push([botId, { ...patch }])
        if (state.held) {
          const hold = state.held
          state.held = null
          return hold(patch)
        }
        if (patch.enabled !== undefined) state.schedule.enabled = patch.enabled
        if (patch.dailyAt !== undefined) state.schedule.dailyAt = patch.dailyAt
        return { ok: true, value: { ...state.schedule } }
      },
      memoryConsolidationRun: async () => ({ ok: true, value: {} }),
      memorySuggestionResolve: async () => ({ ok: true, value: {} }),
      factsList: async () => ({ ok: true, value: [] }),
      factsAdd: async () => ({ ok: true, value: {} }),
      factsUpdate: async () => ({ ok: true, value: {} }),
      factsForget: async () => ({ ok: true, value: {} }),
      factsHistory: async () => ({ ok: true, value: [] }),
      onChanged: () => () => {},
    },
  }
  return { api, state }
}

async function mount(initial) {
  const { api, state } = makeApi(initial)
  window.api = api
  container.innerHTML = ''
  const root = createRoot(container)
  await TestUtils.act(async () => {
    root.render(React.createElement(AntApp, null, React.createElement(BotMemoryPanel, { botId: 'bot_a', locale: 'en' })))
  })
  const input = () => container.querySelector('input[type="time"]')
  const sw = () => container.querySelector('button.ant-switch, [role="switch"]')
  await waitFor(() => input() && input().value === state.schedule.dailyAt)
  return {
    state,
    input,
    sw,
    async changeTime(value) {
      return withFake500(async () => {
        await TestUtils.act(async () => {
          TestUtils.Simulate.change(input(), { target: { value } })
        })
      })
    },
    async blur() {
      await TestUtils.act(async () => {
        TestUtils.Simulate.blur(input())
      })
    },
    async clickSwitch() {
      await TestUtils.act(async () => {
        const el = sw()
        assert.ok(el, 'missing schedule switch')
        el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
      })
    },
    async unmount() {
      await TestUtils.act(async () => {
        root.unmount()
      })
      container.innerHTML = ''
    },
  }
}

try {
  await check('pending time edit survives a previous save response; blur persists it', async () => {
    const p = await mount({ enabled: true, dailyAt: '03:00' })
    try {
      let releaseFirst
      p.state.held = () =>
        new Promise((resolve) => {
          releaseFirst = () => {
            p.state.schedule.dailyAt = '08:30'
            resolve({ ok: true, value: { ...p.state.schedule } })
          }
        })

      const first = await p.changeTime('08:30')
      assert.equal(first.length, 1, 'expected a debounced timer for 08:30')
      await fireQueued(first[0])
      await waitFor(() => p.state.calls.length === 1)
      assert.deepEqual(p.state.calls[0], ['bot_a', { dailyAt: '08:30' }])

      const second = await p.changeTime('09:00')
      assert.equal(second.length, 1, 'expected a debounced timer for 09:00')
      assert.equal(p.input().value, '09:00')

      await TestUtils.act(async () => {
        releaseFirst()
      })
      await sleep(20)
      assert.equal(p.input().value, '09:00', 'stale 08:30 response overwrote the pending 09:00 edit')

      await p.blur()
      await waitFor(() => p.state.calls.length === 2)
      assert.deepEqual(p.state.calls[1], ['bot_a', { dailyAt: '09:00' }], 'blur dropped the pending 09:00 edit')
    } finally {
      await p.unmount()
    }
  })

  await check('pending time edit is flushed when the panel unmounts before the timer fires', async () => {
    const p = await mount({ enabled: true, dailyAt: '03:00' })
    const pending = await p.changeTime('07:15')
    assert.equal(pending.length, 1, 'expected a debounced timer for 07:15')
    await p.unmount()
    await waitFor(() => p.state.calls.length === 1)
    assert.deepEqual(p.state.calls[0], ['bot_a', { dailyAt: '07:15' }])
  })

  await check('toggling the switch while a time edit is pending persists both fields', async () => {
    const p = await mount({ enabled: true, dailyAt: '03:00' })
    try {
      const pending = await p.changeTime('10:20')
      assert.equal(pending.length, 1)
      await p.clickSwitch()
      await waitFor(() => p.state.calls.length === 1)
      assert.deepEqual(p.state.calls[0], ['bot_a', { enabled: false, dailyAt: '10:20' }])
      assert.equal(p.sw().getAttribute('aria-checked'), 'false')
    } finally {
      await p.unmount()
    }
  })
} finally {
  if (mutPath) rmSync(mutPath, { force: true })
}

console.log(`\nbots/botMemoryPanelSchedule.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
