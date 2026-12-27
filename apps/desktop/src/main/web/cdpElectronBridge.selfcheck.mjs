/**
 * Run: node --import tsx apps/desktop/src/main/web/cdpElectronBridge.selfcheck.mjs
 *
 * Deterministic pure-node gate over the Electron-compatible CDP bridge:
 * offscreen BrowserWindow (loadFile → executeJavaScript → printToPDF option
 * conversion → capturePage/VirtualNativeImage), WebContentsView debugger
 * forwarding + navigationHistory, and CdpSession Fetch interception
 * (cancel → failRequest, allow → continueRequest, 3xx → will-redirect).
 * Negative control: FATIAO_CDP_BRIDGE_NEGCTL=1 inverts the blocked-request
 * expectation so the gate turns red if the check is decorative.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { createCdpElectronBridge } from './cdpElectronBridge.ts'
import { parsePngDimensions } from './virtualNativeImage.ts'

const NEGCTL = process.env.FATIAO_CDP_BRIDGE_NEGCTL === '1'
let checks = 0
function check(cond, label) {
  checks++
  assert.ok(cond, label)
}
async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function makePng(w, h) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4
      raw[o] = x * 10
      raw[o + 1] = y * 20
      raw[o + 2] = 120
      raw[o + 3] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-cdp-bridge-selfcheck-'))
const fakeBin = join(root, 'fake-chromium')
writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')
chmodSync(fakeBin, 0o755)
const htmlFile = join(root, 'page.html')
writeFileSync(htmlFile, '<!doctype html><html><body>hello</body></html>', 'utf8')
const screenshotPng = makePng(20, 10)

const state = {
  spawned: [],
  sockets: [],
  calls: [],
  nextContext: 1,
  nextTarget: 1,
  nextSession: 1,
  history: [{ id: 1, url: 'about:blank', title: 'about' }],
  currentUrl: 'about:blank',
  interceptSend: null,
  manualNavigate: false,
  nextNavigateLoaderId: null,
  lastNavigate: null,
}

class FakeChild extends EventEmitter {
  constructor(command, args) {
    super()
    this.pid = 5000 + state.spawned.length
    this.command = command
    this.args = args
    this.exitCode = null
    this.killed = false
    this.killSignals = []
    this.stderr = new EventEmitter()
    this.stdout = new EventEmitter()
    setImmediate(() => {
      this.stderr.emit(
        'data',
        Buffer.from('DevTools listening on ws://127.0.0.1:9333/devtools/browser/selfcheck\n'),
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
    setImmediate(() => {
      this.readyState = 1
      this.emit('open')
    })
  }
  reply(id, result) {
    this.emit('message', Buffer.from(JSON.stringify({ id, result })))
  }
  emitEvent(method, params, sessionId) {
    this.emit(
      'message',
      Buffer.from(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) })),
    )
  }
  send(data, cb) {
    const msg = JSON.parse(String(data))
    state.calls.push(msg)
    if (typeof state.interceptSend === 'function' && state.interceptSend(msg, this)) {
      if (typeof cb === 'function') setImmediate(() => cb())
      return
    }
    let result = {}
    if (msg.method === 'Target.createBrowserContext') {
      result = { browserContextId: `ctx-${state.nextContext++}` }
    } else if (msg.method === 'Target.createTarget') {
      result = { targetId: `target-${state.nextTarget++}` }
    } else if (msg.method === 'Target.attachToTarget') {
      result = { sessionId: `session-${state.nextSession++}` }
    } else if (msg.method === 'Page.navigate') {
      const url = String(msg.params?.url ?? '')
      state.currentUrl = url
      state.history.push({ id: state.history.length + 1, url, title: 'Test Page' })
      const loaderId = state.nextNavigateLoaderId || 'loader-1'
      state.nextNavigateLoaderId = null
      result = { frameId: 'main-frame', loaderId }
      this.reply(msg.id, result)
      if (state.manualNavigate) {
        state.lastNavigate = { url, ws: this, sessionId: msg.sessionId, loaderId }
      } else {
        if (msg.sessionId) {
          this.emitEvent(
            'Page.frameNavigated',
            { frame: { id: 'main-frame', url, loaderId } },
            msg.sessionId,
          )
          this.emitEvent('Page.loadEventFired', { timestamp: Date.now() }, msg.sessionId)
        }
      }
      if (typeof cb === 'function') setImmediate(() => cb())
      return
    } else if (msg.method === 'Page.getNavigationHistory') {
      result = {
        currentIndex: state.history.length - 1,
        entries: state.history.map((e) => ({ id: e.id, url: e.url, title: e.title })),
      }
    } else if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression ?? '')
      if (expr.includes('throw')) {
        result = {
          result: { type: 'object', subtype: 'error' },
          exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } },
        }
      } else if (expr === 'document.documentElement.outerHTML') {
        result = { result: { type: 'string', value: '<html><body>hello</body></html>' } }
      } else if (expr === '1+2' || expr === '2+2') {
        result = { result: { type: 'number', value: expr === '1+2' ? 3 : 4 } }
      } else {
        result = { result: { type: 'string', value: 'Test Page' } }
      }
    } else if (msg.method === 'Page.printToPDF') {
      result = { data: Buffer.from('%PDF-1.4 fake-headless').toString('base64') }
    } else if (msg.method === 'Page.captureScreenshot') {
      result = { data: screenshotPng.toString('base64') }
    }
    this.reply(msg.id, result)
    if (typeof cb === 'function') setImmediate(() => cb())
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    setImmediate(() => this.emit('close'))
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

const bridge = createCdpElectronBridge({
  binaryPath: fakeBin,
  idleMs: 60_000,
  spawnFn,
  wsFactory,
  startupTimeoutMs: 2000,
  requestTimeoutMs: 2000,
})

try {
  check(Object.isFrozen(bridge), 'bridge runtime is frozen')
  check(!bridge.getChromiumStatus().running, 'bridge does not spawn Chromium eagerly')

  // ── nativeImage ─────────────────────────────────────────────────────────
  const directImg = bridge.nativeImage.createFromBuffer(screenshotPng)
  check(directImg.getSize().width === 20 && directImg.getSize().height === 10, 'nativeImage createFromBuffer parses PNG dimensions')
  check(!directImg.isEmpty(), 'nativeImage createFromBuffer is not empty')
  check(bridge.nativeImage.createEmpty().isEmpty(), 'nativeImage createEmpty is empty')
  check(parsePngDimensions(Buffer.from('not png')).width === 0, 'invalid PNG dimensions are 0x0')
  check(directImg.toDataURL().startsWith('data:image/png;base64,'), 'toDataURL returns PNG data URL')

  // ── CdpBrowserWindow ────────────────────────────────────────────────────
  const win = bridge.createOffscreenBrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { partition: 'fatiao-pdf:memory', javascript: true },
  })
  check(win.webContents && typeof win.webContents.loadFile === 'function', 'window exposes webContents')
  check(JSON.stringify(win.getContentSize()) === JSON.stringify([800, 600]), 'initial content size matches options')
  win.setContentSize(1024, 768)
  check(JSON.stringify(win.getContentSize()) === JSON.stringify([1024, 768]), 'setContentSize updates content size')
  win.setBounds({ x: 10, y: 20, width: 640, height: 480 })
  const bounds = win.getBounds()
  check(bounds.x === 10 && bounds.y === 20 && bounds.width === 640 && bounds.height === 480, 'setBounds/getBounds round-trip')
  check(win.getNormalBounds().width === 640, 'getNormalBounds mirrors bounds')
  let childAdded = 0
  let childRemoved = 0
  const childView = {}
  win.contentView.addChildView(childView)
  childAdded++
  win.contentView.removeChildView(childView)
  childRemoved++
  check(childAdded === 1 && childRemoved === 1, 'contentView child registry is no-op-safe')
  check(!win.isVisible(), 'window starts hidden')
  win.show()
  check(win.isVisible(), 'show makes window visible')
  win.showInactive()
  win.hide()
  check(!win.isVisible(), 'hide makes window hidden')
  check(!win.isMinimized() && !win.isMaximized() && !win.isFullScreen(), 'window flags default false')
  win.focus()

  const winEvents = []
  win.webContents.on('did-start-loading', () => winEvents.push('start'))
  win.webContents.on('did-finish-load', () => winEvents.push('finish'))
  win.webContents.on('did-stop-loading', () => winEvents.push('stop'))
  win.webContents.on('did-navigate', (_e, url) => winEvents.push(`navigate:${url}`))
  win.webContents.on('page-title-updated', (_e, title) => winEvents.push(`title:${title}`))

  await win.loadFile(htmlFile)
  const fileUrl = pathToFileURL(htmlFile).href
  check(win.webContents.getURL() === fileUrl, 'loadFile navigates to file:// URL')
  check(!win.webContents.isLoading(), 'loading clears after load')
  check(winEvents.includes('start'), 'did-start-loading emitted')
  check(winEvents.includes('finish'), 'did-finish-load emitted')
  check(winEvents.includes('stop'), 'did-stop-loading emitted')
  check(winEvents.includes(`navigate:${fileUrl}`), 'did-navigate carries URL')
  check(winEvents.includes('title:Test Page'), 'page-title-updated synced from history')
  check(win.webContents.getTitle() === 'Test Page', 'getTitle returns navigation title')

  const evalResult = await win.webContents.executeJavaScript('1+2', true)
  check(evalResult === 3, 'executeJavaScript returns evaluated value')
  await assert.rejects(
    () => win.webContents.executeJavaScript('throw new Error("boom")'),
    /Runtime\.evaluate failed/,
    'executeJavaScript rejects on exceptionDetails',
  )

  // ── printToPDF option conversion ─────────────────────────────────────────
  const pdf = await win.webContents.printToPDF({
    printBackground: true,
    landscape: true,
    pageSize: 'A4',
    margins: { top: 1, bottom: 0.5, left: 0.25, right: 0.25 },
    preferCSSPageSize: false,
    displayHeaderFooter: true,
    headerTemplate: '<span>H</span>',
    footerTemplate: '<span>F</span>',
  })
  check(Buffer.isBuffer(pdf), 'printToPDF returns a Buffer')
  check(pdf.equals(Buffer.from('%PDF-1.4 fake-headless')), 'printToPDF decodes base64 data')
  const pdfCall1 = [...state.calls].reverse().find((c) => c.method === 'Page.printToPDF')
  check(Boolean(pdfCall1), 'Page.printToPDF called')
  check(Math.abs(pdfCall1.params.paperWidth - 8.2677) < 0.01, 'A4 paperWidth in inches')
  check(Math.abs(pdfCall1.params.paperHeight - 11.6929) < 0.01, 'A4 paperHeight in inches')
  check(pdfCall1.params.marginTop === 1 && pdfCall1.params.marginBottom === 0.5, 'margins map to inch fields')
  check(pdfCall1.params.marginLeft === 0.25 && pdfCall1.params.marginRight === 0.25, 'left/right margins map')
  check(pdfCall1.params.landscape === true, 'landscape forwarded')
  check(pdfCall1.params.printBackground === true, 'printBackground forwarded')
  check(pdfCall1.params.preferCSSPageSize === false, 'preferCSSPageSize forwarded')
  check(pdfCall1.params.displayHeaderFooter === true, 'displayHeaderFooter forwarded')
  check(pdfCall1.params.headerTemplate === '<span>H</span>', 'headerTemplate forwarded')

  await win.webContents.printToPDF({
    pageSize: { width: 215900, height: 279400 },
    marginsType: 1,
  })
  const pdfCall2 = [...state.calls].reverse().find((c) => c.method === 'Page.printToPDF')
  check(Math.abs(pdfCall2.params.paperWidth - 8.5) < 0.01, 'micron pageSize width converts to inches')
  check(Math.abs(pdfCall2.params.paperHeight - 11) < 0.01, 'micron pageSize height converts to inches')
  check(
    pdfCall2.params.marginTop === 0 &&
      pdfCall2.params.marginBottom === 0 &&
      pdfCall2.params.marginLeft === 0 &&
      pdfCall2.params.marginRight === 0,
    'marginsType 1 maps to zero margins',
  )

  // ── capturePage + VirtualNativeImage resize ──────────────────────────────
  const shot = await win.webContents.capturePage({ x: 5, y: 6, width: 7, height: 8 })
  const shotCall = [...state.calls].reverse().find((c) => c.method === 'Page.captureScreenshot')
  check(shotCall.params.format === 'png', 'capturePage requests PNG')
  check(
    shotCall.params.clip.x === 5 &&
      shotCall.params.clip.y === 6 &&
      shotCall.params.clip.width === 7 &&
      shotCall.params.clip.height === 8 &&
      shotCall.params.clip.scale === 1,
    'capturePage forwards clip rect',
  )
  check(shot.getSize().width === 20 && shot.getSize().height === 10, 'capturePage image dimensions parsed')
  check(shot.toPNG().equals(screenshotPng), 'capturePage preserves PNG bytes')
  const resizedShot = shot.resize({ width: 40, height: 20 })
  check(resizedShot.getSize().width === 40 && resizedShot.getSize().height === 20, 'VirtualNativeImage resize updates dimensions')
  check(parsePngDimensions(resizedShot.toPNG()).width === 40, 'resized image is a valid PNG')

  // ── navigationHistory ────────────────────────────────────────────────────
  check(win.webContents.navigationHistory.canGoBack(), 'navigationHistory canGoBack after navigation')
  check(!win.webContents.navigationHistory.canGoForward(), 'navigationHistory cannot go forward at end')
  win.webContents.navigationHistory.goBack()
  await waitFor(
    () => state.calls.some((c) => c.method === 'Page.navigateToHistoryEntry'),
    1000,
    'goBack dispatch',
  )
  const backCall = state.calls.find((c) => c.method === 'Page.navigateToHistoryEntry')
  check(backCall.params.entryId === 1, 'goBack navigates to previous history entry id')

  // ── CdpWebContentsView + debugger forwarding ─────────────────────────────
  const view = bridge.createWebContentsView({ webPreferences: { partition: 'view-part' } })
  view.setBounds({ x: 0, y: 0, width: 900, height: 500 })
  check(view.getBounds().width === 900 && view.getBounds().height === 500, 'view setBounds/getBounds')
  const viewTarget = await view.webContents.ensureTarget()
  check(Boolean(viewTarget.targetId && viewTarget.sessionId), 'view lazily creates CDP target')
  const metricsCalls = state.calls.filter(
    (c) => c.method === 'Emulation.setDeviceMetricsOverride' && c.sessionId === viewTarget.sessionId,
  )
  check(
    metricsCalls.some((c) => c.params.width === 900 && c.params.height === 500),
    'view bounds applied as emulated viewport',
  )
  view.webContents.debugger.attach('1.3')
  check(view.webContents.debugger.isAttached(), 'debugger attach/isAttached')
  const dbgResult = await view.webContents.debugger.sendCommand('Runtime.evaluate', {
    expression: '2+2',
    returnByValue: true,
  })
  check(dbgResult.result.value === 4, 'debugger.sendCommand returns CDP result')
  const dbgCall = [...state.calls]
    .reverse()
    .find((c) => c.method === 'Runtime.evaluate' && c.sessionId === viewTarget.sessionId)
  check(dbgCall && dbgCall.params.expression === '2+2', 'debugger.sendCommand forwards sessionId')
  const debugMessages = []
  view.webContents.debugger.on('message', (_event, method, params) => {
    debugMessages.push({ method, params })
  })
  state.sockets[0].emitEvent('Console.messageAdded', { message: 'hi' }, viewTarget.sessionId)
  check(
    debugMessages.length === 1 && debugMessages[0].method === 'Console.messageAdded',
    'debugger message listeners receive CDP events',
  )
  await view.webContents.loadURL('https://example.test/view')
  check(view.webContents.getURL() === 'https://example.test/view', 'view loads URL')
  check(view.webContents.navigationHistory.canGoBack(), 'view navigationHistory syncs after load')
  view.webContents.debugger.detach()
  check(!view.webContents.debugger.isAttached(), 'debugger detach')

  // ── CdpSession webRequest interception + will-redirect ──────────────────
  const fetchSession = bridge.fromPartition('fatiao-browser-fetch')
  check(bridge.fromPartition('fatiao-browser-fetch') === fetchSession, 'fromPartition returns stable session')
  check(bridge.getDefaultSession() !== fetchSession, 'default session is distinct from fetch partition')
  fetchSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  const seenRequests = []
  fetchSession.webRequest.onBeforeRequest((details, callback) => {
    seenRequests.push(details)
    const blocked = details.url.includes('blocked')
    callback(blocked ? { cancel: true } : {})
  })
  const fetchWin = bridge.createOffscreenBrowserWindow({
    width: 800,
    height: 600,
    webPreferences: { partition: 'fatiao-browser-fetch' },
  })
  const fetchTarget = await fetchWin.webContents.ensureTarget()
  await waitFor(
    () =>
      state.calls.some(
        (c) => c.method === 'Fetch.enable' && c.sessionId === fetchTarget.sessionId,
      ),
    1000,
    'Fetch.enable on session target',
  )
  const fetchEnable = state.calls.find(
    (c) => c.method === 'Fetch.enable' && c.sessionId === fetchTarget.sessionId,
  )
  check(
    Array.isArray(fetchEnable.params.patterns) && fetchEnable.params.patterns[0].urlPattern === '*',
    'Fetch.enable intercepts all URLs',
  )

  const socket = state.sockets[0]
  socket.emitEvent(
    'Fetch.requestPaused',
    {
      requestId: 'req-safe',
      request: { url: 'https://safe.example/page', method: 'GET' },
      resourceType: 'Document',
    },
    fetchTarget.sessionId,
  )
  await waitFor(
    () => state.calls.some(
      (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-safe',
    ),
    1000,
    'safe URL continue',
  )
  check(
    !state.calls.some((c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-safe'),
    'safe URL is continued, not failed',
  )
  check(
    seenRequests.some((d) => d.url === 'https://safe.example/page' && d.method === 'GET'),
    'onBeforeRequest receives details',
  )

  socket.emitEvent(
    'Fetch.requestPaused',
    {
      requestId: 'req-blocked',
      request: { url: 'https://blocked.example/page', method: 'GET' },
      resourceType: 'Document',
    },
    fetchTarget.sessionId,
  )
  await waitFor(
    () => state.calls.some((c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-blocked'),
    1000,
    'blocked URL failRequest',
  )
  const failCall = state.calls.find(
    (c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-blocked',
  )
  check(
    (failCall.params.errorReason === 'BlockedByClient') !== NEGCTL,
    'blocked URL is failed with BlockedByClient',
  )
  check(
    !state.calls.some(
      (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-blocked',
    ),
    'blocked URL is not continued',
  )

  const redirects = []
  fetchWin.webContents.on('will-redirect', (event) => {
    redirects.push({ url: event.url, callsBefore: state.calls.length })
    if (event.url.includes('evil')) event.preventDefault()
  })
  socket.emitEvent(
    'Fetch.requestPaused',
    {
      requestId: 'req-redirect',
      request: { url: 'https://safe.example/old', method: 'GET' },
      resourceType: 'Document',
      responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: 'https://safe.example/new' }],
    },
    fetchTarget.sessionId,
  )
  await waitFor(
    () => state.calls.some(
      (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-redirect',
    ),
    1000,
    'redirect continue',
  )
  check(
    redirects.length === 1 && redirects[0].url === 'https://safe.example/new',
    'will-redirect emitted with Location URL',
  )
  check(
    redirects[0].callsBefore <=
      state.calls.findIndex(
        (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-redirect',
      ),
    'will-redirect emitted before the request continues',
  )

  socket.emitEvent(
    'Fetch.requestPaused',
    {
      requestId: 'req-redirect-evil',
      request: { url: 'https://safe.example/old2', method: 'GET' },
      resourceType: 'Document',
      responseStatusCode: 301,
      responseHeaders: { Location: 'https://evil.example/landing' },
    },
    fetchTarget.sessionId,
  )
  await waitFor(
    () => state.calls.some(
      (c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-redirect-evil',
    ),
    1000,
    'prevented redirect fail',
  )
  check(
    !state.calls.some(
      (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-redirect-evil',
    ),
    'preventDefault on will-redirect prevents continuation',
  )

  // ── session clearStorageData / clearCache ───────────────────────────────
  const createContextsBefore = state.calls.filter(
    (c) => c.method === 'Target.createBrowserContext',
  ).length
  await fetchSession.clearStorageData()
  check(
    state.calls.some(
      (c) =>
        c.method === 'Target.disposeBrowserContext' &&
        c.params.browserContextId === fetchTarget.browserContextId,
    ),
    'clearStorageData disposes partition browser context',
  )
  check(
    state.calls.filter((c) => c.method === 'Target.createBrowserContext').length >
      createContextsBefore,
    'clearStorageData recreates partition browser context',
  )
  await fetchSession.clearCache()
  check(
    state.calls.some((c) => c.method === 'Network.clearBrowserCache'),
    'clearCache forwards Network.clearBrowserCache',
  )

  // ── regression: concurrent navigation race & stale loadingFailed ─────────
  state.interceptSend = null
  state.manualNavigate = false
  state.nextNavigateLoaderId = null
  state.lastNavigate = null
  let interceptedCreate = null
  state.interceptSend = (msg, ws) => {
    if (msg.method === 'Target.createTarget') {
      interceptedCreate = { msg, ws }
      state.interceptSend = null
      return true
    }
    return false
  }
  const raceWin = bridge.createOffscreenBrowserWindow({
    show: false,
    webPreferences: { partition: 'fatiao-race', javascript: true },
    idleDestroyMs: 60_000,
  })
  const urlA = 'https://race.example/a'
  const urlB = 'https://race.example/b'
  state.manualNavigate = true
  state.nextNavigateLoaderId = 'loader-b'
  let raceASettled = false
  let raceBSettled = false
  const pAOutcome = raceWin.loadURL(urlA).then(
    () => {
      raceASettled = true
      return { ok: true }
    },
    (err) => {
      raceASettled = true
      return { ok: false, err }
    },
  )
  const pBOutcome = raceWin.loadURL(urlB).then(
    () => {
      raceBSettled = true
      return { ok: true }
    },
    (err) => {
      raceBSettled = true
      return { ok: false, err }
    },
  )
  await waitFor(() => Boolean(interceptedCreate), 1000, 'Target.createTarget intercepted')
  check(!raceASettled && !raceBSettled, 'both navigations wait on pending ensureTarget')
  const raceTargetId = `target-${state.nextTarget++}`
  interceptedCreate.ws.reply(interceptedCreate.msg.id, { targetId: raceTargetId })
  const outcomeA = await pAOutcome
  check(outcomeA.ok === false, 'superseded loadURL rejects')
  check(
    outcomeA.err && outcomeA.err.code === -3 && /ERR_ABORTED/.test(String(outcomeA.err.message)),
    'superseded loadURL rejects with net::ERR_ABORTED',
  )
  await waitFor(
    () =>
      state.calls.some((c) => c.method === 'Page.navigate' && c.params?.url === urlB) &&
      state.lastNavigate?.url === urlB,
    1000,
    'urlB Page.navigate dispatched',
  )
  check(
    !state.calls.some((c) => c.method === 'Page.navigate' && c.params?.url === urlA),
    'superseded urlA never sends stale Page.navigate',
  )
  const raceNav = state.lastNavigate
  raceNav.ws.emitEvent(
    'Network.loadingFailed',
    {
      requestId: 'race-stale-doc',
      type: 'Document',
      loaderId: 'loader-a',
      canceled: true,
      errorText: 'net::ERR_ABORTED',
    },
    raceNav.sessionId,
  )
  await new Promise((r) => setTimeout(r, 20))
  check(!raceBSettled, 'stale mismatched loadingFailed does not abort current navigation')
  raceNav.ws.emitEvent(
    'Page.frameNavigated',
    { frame: { id: 'main-frame', url: urlB, loaderId: 'loader-b' } },
    raceNav.sessionId,
  )
  raceNav.ws.emitEvent('Page.loadEventFired', { timestamp: Date.now() }, raceNav.sessionId)
  const outcomeB = await pBOutcome
  check(outcomeB.ok === true, 'current urlB load completes after stale failure ignored')
  state.manualNavigate = false
  await raceWin.destroy()

  // ── regression: subframe loadingFailed must not abort top-level load ────
  state.manualNavigate = true
  state.nextNavigateLoaderId = 'loader-top'
  state.lastNavigate = null
  const subWin = bridge.createOffscreenBrowserWindow({
    show: false,
    webPreferences: { partition: 'fatiao-subframe', javascript: true },
    idleDestroyMs: 60_000,
  })
  let subFailed = false
  let subSettled = false
  subWin.webContents.on('did-fail-load', () => {
    subFailed = true
  })
  const pSubOutcome = subWin.loadURL('https://sub.example/top').then(
    () => {
      subSettled = true
      return { ok: true }
    },
    (err) => {
      subSettled = true
      return { ok: false, err }
    },
  )
  await waitFor(
    () => state.lastNavigate?.url === 'https://sub.example/top',
    1000,
    'subframe test top navigation dispatched',
  )
  const subNav = state.lastNavigate
  subNav.ws.emitEvent(
    'Network.requestWillBeSent',
    {
      requestId: 'subframe-doc',
      type: 'Document',
      frameId: 'child-frame',
      loaderId: 'loader-child',
    },
    subNav.sessionId,
  )
  subNav.ws.emitEvent(
    'Network.loadingFailed',
    {
      requestId: 'subframe-doc',
      type: 'Document',
      frameId: 'child-frame',
      loaderId: 'loader-child',
      errorText: 'net::ERR_FAILED',
    },
    subNav.sessionId,
  )
  await new Promise((r) => setTimeout(r, 20))
  check(!subSettled && !subFailed, 'subframe loadingFailed does not abort top-level navigation')
  subNav.ws.emitEvent(
    'Page.frameNavigated',
    { frame: { id: 'main-frame', url: 'https://sub.example/top', loaderId: 'loader-top' } },
    subNav.sessionId,
  )
  subNav.ws.emitEvent('Page.loadEventFired', { timestamp: Date.now() }, subNav.sessionId)
  const subOutcome = await pSubOutcome
  check(subOutcome.ok === true && !subFailed, 'top-level load completes despite subframe failure')
  state.manualNavigate = false
  await subWin.destroy()

  // ── regression: webPreferences.javascript:false parity ──────────────────
  const jsOffWin = bridge.createOffscreenBrowserWindow({
    show: false,
    webPreferences: { partition: 'fatiao-js-off', javascript: false },
    idleDestroyMs: 60_000,
  })
  const jsOffTarget = await jsOffWin.webContents.ensureTarget()
  check(
    state.calls.some(
      (c) =>
        c.method === 'Emulation.setScriptExecutionDisabled' &&
        c.params?.value === true &&
        c.sessionId === jsOffTarget.sessionId,
    ),
    'javascript:false sends Emulation.setScriptExecutionDisabled value:true',
  )
  await jsOffWin.destroy()

  // ── regression: idle offscreen window auto-destroy + Chromium reap ──────
  const idleBridge = createCdpElectronBridge({
    binaryPath: fakeBin,
    idleMs: 200,
    spawnFn,
    wsFactory,
    startupTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  })
  const idleWin = idleBridge.createOffscreenBrowserWindow({
    show: false,
    webPreferences: { partition: 'fatiao-idle' },
  })
  let idleDestroyedEvents = 0
  let idleClosedEvents = 0
  idleWin.webContents.on('destroyed', () => {
    idleDestroyedEvents++
  })
  idleWin.on('closed', () => {
    idleClosedEvents++
  })
  const idleTarget = await idleWin.webContents.ensureTarget()
  check(idleBridge.getChromiumStatus().activeTargets === 1, 'idle test target active initially')
  await waitFor(() => idleWin.isDestroyed(), 2000, 'idle window auto-destroy')
  check(idleDestroyedEvents === 1, 'idle auto-destroy emits webContents destroyed')
  check(idleClosedEvents === 1, 'idle auto-destroy emits window closed')
  await waitFor(() => !idleBridge.getChromiumStatus().running, 3000, 'Chromium idle reap')
  check(idleBridge.getChromiumStatus().activeTargets === 0, 'idle auto-destroy closes CDP target')
  check(
    state.calls.some(
      (c) => c.method === 'Target.closeTarget' && c.params?.targetId === idleTarget.targetId,
    ),
    'idle auto-destroy sends Target.closeTarget',
  )
  await idleBridge.shutdown()

  check(bridge.getChromiumStatus().running, 'bridge reports running Chromium')
  check(bridge.getChromiumStatus().activeTargets >= 2, 'bridge reports active targets')

  await win.destroy()
  check(win.isDestroyed(), 'window destroy marks destroyed')
  check(win.webContents.isDestroyed(), 'window destroy destroys webContents')
  await view.webContents.close()
  check(view.webContents.isDestroyed(), 'webContents close marks destroyed')
  await fetchWin.destroy()

  await bridge.shutdown()
  check(!bridge.getChromiumStatus().running, 'shutdown stops Chromium')
  await bridge.shutdown()
  check(!bridge.getChromiumStatus().running, 'shutdown is idempotent')

  console.log(`cdpElectronBridge.selfcheck: ${checks} checks passed`)
} finally {
  try {
    await bridge.shutdown()
  } catch {
    /* ignore */
  }
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
