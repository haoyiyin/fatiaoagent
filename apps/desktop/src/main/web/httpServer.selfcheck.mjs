#!/usr/bin/env node
/**
 * httpServer.selfcheck — real loopback HTTP + WebSocket WebUI runtime gate.
 *
 * Run: node --import tsx apps/desktop/src/main/web/httpServer.selfcheck.mjs
 *
 * Boots the actual pure-Node server on 127.0.0.1:0 and verifies auth, RPC +
 * binary codec, IPC broadcasts, interactive dialogs, staged save/download,
 * uploads/fs, allowlisted proxying (HTTP + WS), OAuth callback relay and the
 * fail-closed rejections (401/403/404/400/429).
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { isTrustedSenderForEvent } from '../ipcSender.ts'
import { initWebAuth } from './webAuth.ts'
import { encodeRpcValue, decodeRpcValue } from './rpcCodec.ts'
import {
  dialog,
  ipcMain,
  virtualMainWindow,
} from './electronRuntimeShim.ts'
import { startWebServer } from './httpServer.ts'

const require = createRequire(import.meta.url)
const Ws = require('ws')

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

function listenHttp(handler) {
  return new Promise((resolveListen, rejectListen) => {
    const srv = http.createServer(handler)
    srv.once('error', rejectListen)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      resolveListen({ server: srv, port: addr.port })
    })
  })
}
function closeHttp(srv) {
  return new Promise((resolveClose) => {
    try {
      srv.close(() => resolveClose())
      srv.closeAllConnections?.()
    } catch {
      resolveClose()
    }
  })
}
function openWs(url, headers = {}) {
  return new Promise((resolveOpen, rejectOpen) => {
    const ws = new Ws(url, { headers })
    const timer = setTimeout(() => rejectOpen(new Error('WS open timeout')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      resolveOpen(ws)
    })
    ws.once('error', (err) => {
      clearTimeout(timer)
      rejectOpen(err)
    })
  })
}
function waitWsEvent(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      rejectEvent(new Error('WS event timeout'))
    }, timeoutMs)
    function onMessage(raw) {
      let frame
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (frame && frame.type === 'event' && predicate(frame)) {
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolveEvent(frame)
      }
    }
    ws.on('message', onMessage)
  })
}
function waitWsMessage(ws, timeoutMs = 5000) {
  return new Promise((resolveMsg, rejectMsg) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg)
      rejectMsg(new Error('WS message timeout'))
    }, timeoutMs)
    function onMsg(raw) {
      clearTimeout(timer)
      ws.off('message', onMsg)
      resolveMsg(raw)
    }
    ws.once('message', onMsg)
  })
}
function rawGet(port, path, headers = {}) {
  return new Promise((resolveGet, rejectGet) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        resolveGet({
          status: res.statusCode,
          headers: res.headers,
          body: raw.toString('utf8'),
          raw,
        })
      })
    })
    req.on('error', rejectGet)
    req.end()
  })
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-http-server-'))
const savedToken = process.env.FATIAO_WEB_TOKEN
const savedOrigins = process.env.FATIAO_WEB_ALLOWED_ORIGINS
let mainServer = null
let eventWs = null
let vdClient = null
let workspaceSrv = null
let oauthSrv = null
let vdWss = null

try {
  delete process.env.FATIAO_WEB_TOKEN
  delete process.env.FATIAO_WEB_ALLOWED_ORIGINS

  const dataRoot = join(root, 'data')
  const rendererDir = join(root, 'renderer')
  mkdirSync(rendererDir, { recursive: true })
  mkdirSync(join(rendererDir, 'assets'), { recursive: true })
  writeFileSync(join(rendererDir, 'index.html'), '<!doctype html><title>fatiao-spa</title>')
  writeFileSync(join(rendererDir, 'app.js'), 'console.log("spa")')
  const assetSource = 'console.log("fatiao-gzip-asset");\n'.repeat(120)
  writeFileSync(join(rendererDir, 'assets', 'app-deadbeef.js'), assetSource)
  writeFileSync(join(root, 'secret.txt'), 'DO-NOT-LEAK')

  const auth = initWebAuth(dataRoot)
  const token = auth.token

  // Mock workspace HTTP preview
  const wsMock = await listenHttp((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`workspace-ok:${req.url}`)
  })
  workspaceSrv = wsMock.server
  const workspacePort = wsMock.port

  // Mock OAuth callback server
  let lastOAuthPath = null
  const oauthMock = await listenHttp((req, res) => {
    lastOAuthPath = req.url
    res.writeHead(302, { location: 'https://example.test/done' })
    res.end()
  })
  oauthSrv = oauthMock.server
  const oauthPort = oauthMock.port

  // Mock VD WebSocket echo
  vdWss = new Ws.WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false })
  await new Promise((resolveListen, rejectListen) => {
    vdWss.once('listening', resolveListen)
    vdWss.once('error', rejectListen)
  })
  const vdPort = vdWss.address().port
  let vdPathSeen = null
  vdWss.on('connection', (socket, req) => {
    vdPathSeen = req.url
    socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
  })

  // Register real IPC handlers on the shim
  let onChannelValue = null
  ipcMain.handle('test:echo', (_event, value) => ({ echoed: value }))
  ipcMain.handle('test:binary', (_event, bytes) => {
    if (!(bytes instanceof Uint8Array)) return { wrongType: true }
    return new Uint8Array([...bytes].reverse())
  })
  ipcMain.handle('test:trust', (event) =>
    isTrustedSenderForEvent(event, () => virtualMainWindow),
  )
  ipcMain.handle('test:openDialog', (event, options) => {
    void event
    return dialog.showOpenDialog(options)
  })
  ipcMain.handle('test:save', async () => {
    const picked = await dialog.showSaveDialog({ defaultPath: 'report.txt' })
    if (picked.canceled) return { wrote: false }
    writeFileSync(picked.filePath, Buffer.from('save-bytes-123'))
    return { wrote: true, filePath: picked.filePath }
  })
  let slowHandlerCalls = 0
  ipcMain.handle('test:slow', async (_event, delayMs) => {
    slowHandlerCalls += 1
    const callNumber = slowHandlerCalls
    await new Promise((resolveDelay) =>
      setTimeout(resolveDelay, typeof delayMs === 'number' ? delayMs : 120),
    )
    const picked = await dialog.showSaveDialog({ defaultPath: 'slow-report.txt' })
    if (!picked.canceled) writeFileSync(picked.filePath, Buffer.from(`slow-${callNumber}`))
    return { slow: true, call: callNumber, bytes: new Uint8Array([4, 5, 6]) }
  })
  ipcMain.on('test:on', (_event, value) => {
    onChannelValue = value
    return value
  })

  mainServer = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    dataRoot,
    rendererDir,
    auth,
    version: '9.9.9-web-test',
    getChromiumStatus: () => ({
      available: true,
      running: true,
      binaryPath: '/fake/chromium',
      activeTargets: 2,
      pid: 1234,
    }),
    isAllowedWorkspacePort: (port) => port === workspacePort,
    isAllowedVdPort: (port) => port === vdPort,
    isAllowedOAuthCallbackPort: (port) => port === oauthPort,
    rpcKeepaliveIntervalMs: 30,
  })
  const base = mainServer.url

  async function call(path, opts = {}) {
    const headers = { ...(opts.headers || {}) }
    if (opts.cookie) headers.cookie = opts.cookie
    let body = opts.body
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(opts.json)
    }
    return fetch(`${base}${path}`, { method: opts.method || 'GET', headers, body, redirect: 'manual', signal: opts.signal })
  }

  // 1. health + unauthenticated RPC
  {
    const res = await call('/api/health')
    const json = await res.json()
    check('1 health returns 200 without auth', res.status === 200)
    check('1 health reports web runtime/version/memory/chromium', json.ok === true && json.runtime === 'web' && json.version === '9.9.9-web-test' && typeof json.uptimeSec === 'number' && typeof json.memoryMb.rss === 'number' && json.chromium && json.chromium.running === true)
    const rpc = await call('/api/rpc', { method: 'POST', json: { channel: 'test:echo', args: ['x'] } })
    check('1 /api/rpc rejects unauthenticated request with 401', rpc.status === 401)
    const status = await call('/api/auth/status')
    const statusJson = await status.json()
    check('1 auth status is false before login', statusJson.authenticated === false)
  }

  // 2. login
  let cookie = ''
  {
    const wrong = await call('/api/auth/login', { method: 'POST', json: { token: 'wrong-token' } })
    check('2 login with wrong token returns 401', wrong.status === 401)
    const good = await call('/api/auth/login', { method: 'POST', json: { token } })
    const setCookie = good.headers.get('set-cookie') || ''
    check('2 login with valid token returns 200 + Set-Cookie', good.status === 200 && setCookie.includes('fatiao_session='))
    check('2 Set-Cookie has HttpOnly/SameSite=Lax/Path=/', /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie) && /Path=\//.test(setCookie))
    cookie = setCookie.split(';')[0]
    const status = await call('/api/auth/status', { cookie })
    const statusJson = await status.json()
    check('2 authenticated auth status is true', statusJson.authenticated === true)
  }

  // 3. authenticated RPC + binary codec + sender trust + Origin gate
  {
    const res = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:echo', args: ['hello'] } })
    const json = await res.json()
    check('3 authenticated RPC echoes result', res.status === 200 && json.ok === true && json.result.echoed === 'hello' && Array.isArray(json.downloads) && json.downloads.length === 0)

    const original = new Uint8Array([1, 2, 3, 250, 255])
    const encodedArgs = encodeRpcValue([original])
    const binRes = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:binary', args: encodedArgs } })
    const binJson = await binRes.json()
    const decoded = decodeRpcValue(binJson.result)
    check('3 Uint8Array round-trips across RPC JSON as {__ftBin:u8}', binJson.ok === true && binJson.result && binJson.result.__ftBin === 'u8' && decoded instanceof Uint8Array && JSON.stringify([...decoded]) === JSON.stringify([255, 250, 3, 2, 1]))

    const trustRes = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:trust', args: [] } })
    const trustJson = await trustRes.json()
    check('3 synthetic event sender passes isTrustedSenderForEvent', trustJson.ok === true && trustJson.result === true)

    const bearerRes = await call('/api/rpc', { method: 'POST', headers: { authorization: `Bearer ${token}` }, json: { channel: 'test:echo', args: ['bearer'] } })
    const bearerJson = await bearerRes.json()
    check('3 Authorization: Bearer token authenticates RPC', bearerRes.status === 200 && bearerJson.ok === true && bearerJson.result.echoed === 'bearer')

    const onRes = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:on', args: ['via-on'] } })
    check('3 ipcMain.on channel is invocable when no handle exists', onRes.status === 200 && onChannelValue === 'via-on')

    const cross = await call('/api/rpc', { method: 'POST', cookie, headers: { origin: 'https://evil.example' }, json: { channel: 'test:echo', args: ['bad'] } })
    check('3 cross-origin POST to /api/rpc is rejected with 403', cross.status === 403)
  }

  // 4. WebSocket events broadcast
  eventWs = await openWs(`ws://127.0.0.1:${mainServer.port}/api/events`, { Cookie: cookie })
  {
    const waitLog = waitWsEvent(eventWs, (frame) => frame.channel === 'agent:log')
    virtualMainWindow.webContents.send('agent:log', { line: 'hello-event', n: 7 })
    const frame = await waitLog
    check('4 WS /api/events receives live webContents.send broadcast', frame.type === 'event' && frame.channel === 'agent:log' && frame.args[0].line === 'hello-event' && frame.args[0].n === 7)

    const waitBin = waitWsEvent(eventWs, (frame) => frame.channel === 'agent:binary')
    virtualMainWindow.webContents.send('agent:binary', new Uint8Array([9, 8, 7]))
    const binFrame = await waitBin
    const restored = decodeRpcValue(binFrame.args)
    check('4 WS event binary payload is preserved via rpcCodec', restored instanceof Array && restored[0] instanceof Uint8Array && JSON.stringify([...restored[0]]) === JSON.stringify([9, 8, 7]))
  }

  // 5. Interactive dialog round-trip over WS + POST /api/dialog/respond
  {
    const waitDialog = waitWsEvent(eventWs, (frame) => frame.channel === 'web:dialog:request')
    const rpcPromise = call('/api/rpc', {
      method: 'POST',
      cookie,
      json: { channel: 'test:openDialog', args: [{ properties: ['openDirectory'], title: 'Pick folder' }] },
    }).then(async (r) => ({ status: r.status, json: await r.json() }))
    const reqFrame = await waitDialog
    const payload = reqFrame.args[0]
    check('5 dialog.showOpenDialog broadcasts web:dialog:request with reqId/kind/options', typeof payload.reqId === 'string' && payload.kind === 'openDirectory' && payload.options && payload.options.title === 'Pick folder')
    const respond = await call('/api/dialog/respond', {
      method: 'POST',
      cookie,
      json: { reqId: payload.reqId, result: { canceled: false, filePaths: ['/tmp/picked-folder'] } },
    })
    const respondJson = await respond.json()
    check('5 /api/dialog/respond accepts browser result', respond.status === 200 && respondJson.ok === true)
    const rpcResult = await rpcPromise
    check('5 dialog promise resolves with browser filePaths', rpcResult.status === 200 && rpcResult.json.ok === true && rpcResult.json.result.canceled === false && rpcResult.json.result.filePaths[0] === '/tmp/picked-folder')
  }

  // 6. showSaveDialog staged output -> download token -> exact bytes
  {
    const saveRes = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:save', args: [] } })
    const saveJson = await saveRes.json()
    const download = Array.isArray(saveJson.downloads) ? saveJson.downloads[0] : null
    check('6 showSaveDialog stages temp export and returns download token', saveJson.ok === true && saveJson.result.wrote === true && download && typeof download.token === 'string' && download.fileName === 'report.txt' && download.url === `/api/download/${download.token}`)
    check('6 staged save file lives under dataRoot/tmp-exports', saveJson.result.filePath.startsWith(resolve(dataRoot, 'tmp-exports') + '/'), saveJson.result.filePath)

    const noAuthDownload = await call(`/api/download/${download.token}`)
    check('6 /api/download requires auth', noAuthDownload.status === 401)
    const dlRes = await call(`/api/download/${download.token}`, { cookie })
    const dlText = await dlRes.text()
    const disposition = dlRes.headers.get('content-disposition') || ''
    check('6 download serves exact bytes', dlRes.status === 200 && dlText === 'save-bytes-123')
    check('6 download sets Content-Disposition filename* and nosniff', /attachment;/.test(disposition) && /filename\*=UTF-8''report\.txt/i.test(disposition) && dlRes.headers.get('x-content-type-options') === 'nosniff')
  }

  // 7. Upload sanitization, fs list/mkdir, proxy allowlist HTTP+WS, OAuth relay
  {
    const rawUp = await call('/api/upload', {
      method: 'POST',
      cookie,
      headers: { 'x-filename': '../../evil.txt', 'content-type': 'application/octet-stream' },
      body: Buffer.from('raw-upload-bytes'),
    })
    const rawJson = await rawUp.json()
    const rawPath = rawJson.paths && rawJson.paths[0]
    check('7 raw upload sanitizes traversal filename and writes staged file', rawUp.status === 200 && rawJson.ok === true && typeof rawPath === 'string' && basename(rawPath) === 'evil.txt' && rawPath.startsWith(resolve(dataRoot, 'tmp-uploads') + '/') && !rawPath.includes('..') && readFileSync(rawPath, 'utf8') === 'raw-upload-bytes')

    const jsonUp = await call('/api/upload', {
      method: 'POST',
      cookie,
      json: { files: [{ name: '..\\..\\nested.json', b64: Buffer.from('{"a":1}').toString('base64') }] },
    })
    const jsonUpBody = await jsonUp.json()
    const jsonPath = jsonUpBody.paths && jsonUpBody.paths[0]
    check('7 JSON upload sanitizes traversal filename', jsonUp.status === 200 && jsonPath && basename(jsonPath) === 'nested.json' && readFileSync(jsonPath, 'utf8') === '{"a":1}')

    const browseDir = join(dataRoot, 'browse')
    mkdirSync(join(browseDir, 'sub'), { recursive: true })
    writeFileSync(join(browseDir, 'a.txt'), 'a')
    const listRes = await call(`/api/fs/list?path=${encodeURIComponent(browseDir)}`, { cookie })
    const listJson = await listRes.json()
    const names = listJson.entries.map((e) => e.name)
    const subEntry = listJson.entries.find((e) => e.name === 'sub')
    const fileEntry = listJson.entries.find((e) => e.name === 'a.txt')
    check('7 /api/fs/list returns currentPath/parentPath/entries', listRes.status === 200 && listJson.currentPath === resolve(browseDir) && listJson.parentPath === resolve(dataRoot) && names.includes('sub') && names.includes('a.txt') && subEntry.isDirectory === true && fileEntry.isDirectory === false)
    const nulRes = await call(`/api/fs/list?path=${encodeURIComponent('bad\0path')}`, { cookie })
    check('7 /api/fs/list rejects NUL bytes with 400', nulRes.status === 400)

    const mkdirRes = await call('/api/fs/mkdir', { method: 'POST', cookie, json: { parentPath: browseDir, name: 'newproj' } })
    const mkdirJson = await mkdirRes.json()
    check('7 /api/fs/mkdir creates project directory', mkdirRes.status === 200 && mkdirJson.ok === true && existsSync(join(browseDir, 'newproj')))
    const badMkdir = await call('/api/fs/mkdir', { method: 'POST', cookie, json: { parentPath: browseDir, name: '../escape' } })
    check('7 /api/fs/mkdir rejects traversal names', badMkdir.status === 400)

    const deniedProxy = await call('/api/proxy/workspace/9999/', { cookie })
    check('7 /api/proxy/workspace rejects unallowlisted port with 403', deniedProxy.status === 403)
    const noAuthProxy = await call(`/api/proxy/workspace/${workspacePort}/x`)
    check('7 /api/proxy/workspace requires auth', noAuthProxy.status === 401)
    const allowedProxy = await call(`/api/proxy/workspace/${workspacePort}/probe?x=1`, { cookie })
    const allowedText = await allowedProxy.text()
    check('7 /api/proxy/workspace proxies allowlisted loopback HTTP', allowedProxy.status === 200 && allowedText === 'workspace-ok:/probe?x=1', allowedText)

    vdClient = await openWs(`ws://127.0.0.1:${mainServer.port}/api/proxy/vd/${vdPort}/echo?x=1`, { Cookie: cookie })
    const vdWait = waitWsMessage(vdClient)
    vdClient.send('vd-ping')
    const vdReply = await vdWait
    check('7 /api/proxy/vd proxies WebSocket (noVNC websockify)', vdReply.toString() === 'vd-ping')
    check('7 VD WS proxy preserves path + query upstream', vdPathSeen === '/echo?x=1', String(vdPathSeen))
    const deniedVd = await call('/api/proxy/vd/9998/', { cookie })
    check('7 /api/proxy/vd rejects unallowlisted port with 403', deniedVd.status === 403)

    const relayRes = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: `http://127.0.0.1:${oauthPort}/callback?code=abc&state=xyz` },
    })
    const relayJson = await relayRes.json()
    check('7 /api/oauth/relay-callback forwards to local mock callback', relayRes.status === 200 && relayJson.ok === true && relayJson.status === 302 && lastOAuthPath === '/callback?code=abc&state=xyz', JSON.stringify({ relayJson, lastOAuthPath }))
    const relayLocalhost = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: `http://localhost:${oauthPort}/cb?code=zzz` },
    })
    const relayLocalhostJson = await relayLocalhost.json()
    check('7 OAuth relay accepts localhost loopback and dials 127.0.0.1', relayLocalhost.status === 200 && relayLocalhostJson.ok === true && lastOAuthPath === '/cb?code=zzz')
    const relayRemote = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: 'http://evil.example:1234/cb' },
    })
    check('7 OAuth relay rejects non-loopback URL (negative control)', relayRemote.status === 400)
    const relayHttps = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: `https://127.0.0.1:${oauthPort}/cb` },
    })
    check('7 OAuth relay rejects non-http scheme', relayHttps.status === 400)
    const relayOwnPort = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: `http://127.0.0.1:${mainServer.port}/cb` },
    })
    check('7 OAuth relay blocks calling the WebUI server own port', relayOwnPort.status === 403)
    const disallowedOauthPort = oauthPort === 23456 ? 23457 : 23456
    const relayDisallowed = await call('/api/oauth/relay-callback', {
      method: 'POST',
      cookie,
      json: { callbackUrl: `http://127.0.0.1:${disallowedOauthPort}/cb` },
    })
    check('7 OAuth relay rejects non-allowlisted callback port', relayDisallowed.status === 403)
  }

  // 8. long-running RPC keepalive + reconnect-safe result recovery
  {
    check('8 server.requestTimeout disabled and headersTimeout bounded', mainServer.server.requestTimeout === 0 && mainServer.server.headersTimeout === 60_000, JSON.stringify({ requestTimeout: mainServer.server.requestTimeout, headersTimeout: mainServer.server.headersTimeout }))

    const slowId = 'slow-keepalive-01'
    const slowBefore = slowHandlerCalls
    const slowRes = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [140], rpcId: slowId } })
    const slowText = await slowRes.text()
    let slowJson = null
    try {
      slowJson = JSON.parse(slowText)
    } catch {}
    check('8 slow POST /api/rpc streams leading whitespace keepalive and still parses as JSON', slowRes.status === 200 && slowText.startsWith(' ') && slowText.trimStart().startsWith('{') && slowJson && slowJson.ok === true && slowJson.result.slow === true, JSON.stringify(slowText.slice(0, 40)))
    check('8 slow POST /api/rpc carries no-store / X-Accel-Buffering headers', slowRes.headers.get('cache-control') === 'no-store' && slowRes.headers.get('x-accel-buffering') === 'no', JSON.stringify({ cacheControl: slowRes.headers.get('cache-control'), xAccel: slowRes.headers.get('x-accel-buffering') }))
    check('8 slow POST invoked underlying handler once', slowHandlerCalls - slowBefore === 1)

    const noAuthResult = await call(`/api/rpc/result/${slowId}`)
    check('8 GET /api/rpc/result requires auth', noAuthResult.status === 401)
    const invalidResult = await call('/api/rpc/result/bad', { cookie })
    check('8 GET /api/rpc/result rejects invalid rpcId with 400', invalidResult.status === 400)
    const missingResult = await call('/api/rpc/result/missing-rpc-0001', { cookie })
    const missingJson = await missingResult.json()
    check('8 GET /api/rpc/result returns 404 for unknown id', missingResult.status === 404 && missingJson.ok === false)

    const doneResult = await call(`/api/rpc/result/${slowId}`, { cookie })
    const doneJson = await doneResult.json()
    const doneDecoded = doneJson.ok === true && doneJson.status === 'done' ? decodeRpcValue(doneJson.payload) : null
    const doneBytes = doneDecoded && doneDecoded.result && doneDecoded.result.bytes
    check('8 GET /api/rpc/result returns done payload with downloads + binary', doneResult.status === 200 && doneJson.ok === true && doneJson.status === 'done' && doneDecoded.ok === true && Array.isArray(doneDecoded.downloads) && doneDecoded.downloads.length === 1 && doneDecoded.downloads[0].fileName === 'slow-report.txt' && doneBytes instanceof Uint8Array && JSON.stringify([...doneBytes]) === JSON.stringify([4, 5, 6]), JSON.stringify({ doneJson, doneDecoded }))

    const pendingId = 'slow-pending-01'
    const pendingPost = call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [180], rpcId: pendingId } }).then(async (r) => ({ status: r.status, json: await r.json() }))
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    const pendingResult = await call(`/api/rpc/result/${pendingId}`, { cookie })
    const pendingJson = await pendingResult.json()
    check('8 GET /api/rpc/result reports pending while in-flight', pendingResult.status === 200 && pendingJson.ok === true && pendingJson.status === 'pending', JSON.stringify(pendingJson))
    const pendingDone = await pendingPost
    check('8 in-flight POST resolves normally after keepalive', pendingDone.status === 200 && pendingDone.json.ok === true && pendingDone.json.result.slow === true)
    const pendingDoneResult = await call(`/api/rpc/result/${pendingId}`, { cookie })
    const pendingDoneJson = await pendingDoneResult.json()
    check('8 GET /api/rpc/result flips to done after completion', pendingDoneJson.ok === true && pendingDoneJson.status === 'done' && pendingDoneJson.payload && pendingDoneJson.payload.ok === true)

    const abortId = 'slow-abort-0001'
    const ac = new AbortController()
    const abortedPost = call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [160], rpcId: abortId }, signal: ac.signal }).catch(() => null)
    await new Promise((resolveWait) => setTimeout(resolveWait, 40))
    ac.abort()
    await abortedPost
    let abortOutcome = null
    const abortDeadline = Date.now() + 2000
    while (Date.now() < abortDeadline) {
      const poll = await call(`/api/rpc/result/${abortId}`, { cookie })
      const pollJson = await poll.json()
      if (pollJson && pollJson.status === 'done') {
        abortOutcome = pollJson
        break
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    }
    const abortDecoded = abortOutcome && abortOutcome.payload ? decodeRpcValue(abortOutcome.payload) : null
    check('8 aborted POST result is recoverable via GET /api/rpc/result/:id', Boolean(abortOutcome) && abortOutcome.ok === true && abortOutcome.status === 'done' && abortDecoded && abortDecoded.ok === true && abortDecoded.result.slow === true && Array.isArray(abortDecoded.downloads) && abortDecoded.downloads.length === 1 && abortDecoded.result.bytes instanceof Uint8Array)

    const dedupId = 'slow-dedup-0001'
    const dedupBefore = slowHandlerCalls
    const [dedupA, dedupB] = await Promise.all([
      call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [120], rpcId: dedupId } }).then(async (r) => ({ status: r.status, json: await r.json() })),
      call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [120], rpcId: dedupId } }).then(async (r) => ({ status: r.status, json: await r.json() })),
    ])
    const dedupRetry = await call('/api/rpc', { method: 'POST', cookie, json: { channel: 'test:slow', args: [120], rpcId: dedupId } })
    const dedupRetryJson = await dedupRetry.json()
    check('8 duplicate POST /api/rpc with same rpcId executes handler once and deduplicates result', dedupA.status === 200 && dedupB.status === 200 && dedupA.json.ok === true && dedupB.json.ok === true && slowHandlerCalls - dedupBefore === 1 && dedupRetry.status === 200 && dedupRetryJson.ok === true && dedupRetryJson.result.call === dedupA.json.result.call, JSON.stringify({ calls: slowHandlerCalls - dedupBefore }))
  }

  // Static SPA + traversal guard
  {
    const rootRes = await call('/')
    const rootText = await rootRes.text()
    check('SPA root serves renderer index.html', rootRes.status === 200 && rootText.includes('fatiao-spa') && (rootRes.headers.get('content-type') || '').includes('text/html'))
    const spaRes = await call('/some/client/route')
    check('SPA fallback serves index.html for non-/api/ path', spaRes.status === 200 && (await spaRes.text()).includes('fatiao-spa'))
    const assetRes = await call('/app.js')
    check('static asset serves JS MIME', assetRes.status === 200 && (assetRes.headers.get('content-type') || '').includes('text/javascript'))
    check('index.html sets Cache-Control no-cache', (rootRes.headers.get('cache-control') || '').includes('no-cache'), rootRes.headers.get('cache-control') || '')
    const gzAsset = await rawGet(mainServer.port, '/assets/app-deadbeef.js', { 'Accept-Encoding': 'gzip' })
    let gzDecoded = ''
    try {
      gzDecoded = gunzipSync(gzAsset.raw).toString('utf8')
    } catch {
      gzDecoded = ''
    }
    check('gzip static asset returns Content-Encoding gzip + Vary, no Content-Length', gzAsset.status === 200 && gzAsset.headers['content-encoding'] === 'gzip' && String(gzAsset.headers.vary || '').includes('Accept-Encoding') && gzAsset.headers['content-length'] === undefined, JSON.stringify(gzAsset.headers))
    check('gzip static asset decompresses to exact source bytes', gzDecoded === assetSource, String(gzDecoded.length))
    check('/assets/* sets Cache-Control immutable', String(gzAsset.headers['cache-control'] || '').includes('immutable'), String(gzAsset.headers['cache-control'] || ''))
    const plainAsset = await rawGet(mainServer.port, '/assets/app-deadbeef.js')
    check('asset without Accept-Encoding is served uncompressed with Content-Length', plainAsset.status === 200 && plainAsset.headers['content-encoding'] === undefined && plainAsset.raw.toString('utf8') === assetSource && String(plainAsset.headers['content-length']) === String(Buffer.byteLength(assetSource)), JSON.stringify(plainAsset.headers))
    const traverse = await rawGet(mainServer.port, '/%2e%2e%2fsecret.txt')
    check('static traversal guard rejects escaping rendererDir (negative control)', traverse.status === 403 && !traverse.body.includes('DO-NOT-LEAK'), `${traverse.status} ${traverse.body}`)
  }

  // Login brute-force 429 (done last: it locks this loopback IP)
  {
    let statuses = []
    for (let i = 0; i < 10; i++) {
      const res = await call('/api/auth/login', { method: 'POST', json: { token: `wrong-${i}` } })
      statuses.push(res.status)
    }
    const blocked = await call('/api/auth/login', { method: 'POST', json: { token } })
    const retryAfter = blocked.headers.get('retry-after')
    check('10 failed logins produce 401s then 429 with Retry-After', statuses.every((s) => s === 401) && blocked.status === 429 && Number(retryAfter) >= 1, JSON.stringify({ statuses, status: blocked.status, retryAfter }))
  }
} catch (err) {
  failed++
  console.error('  FAIL unexpected error —', err && err.stack ? err.stack : String(err))
} finally {
  try {
    eventWs?.terminate?.()
  } catch {}
  try {
    vdClient?.terminate?.()
  } catch {}
  if (mainServer) await mainServer.close()
  if (workspaceSrv) await closeHttp(workspaceSrv)
  if (oauthSrv) await closeHttp(oauthSrv)
  if (vdWss) await new Promise((resolveClose) => vdWss.close(() => resolveClose()))
  if (savedToken === undefined) delete process.env.FATIAO_WEB_TOKEN
  else process.env.FATIAO_WEB_TOKEN = savedToken
  if (savedOrigins === undefined) delete process.env.FATIAO_WEB_ALLOWED_ORIGINS
  else process.env.FATIAO_WEB_ALLOWED_ORIGINS = savedOrigins
  rmSync(root, { recursive: true, force: true })
}

console.log(`httpServer.selfcheck: ${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
