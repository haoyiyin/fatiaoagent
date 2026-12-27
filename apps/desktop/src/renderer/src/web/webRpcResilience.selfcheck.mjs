#!/usr/bin/env node
/**
 * why: Long-running WebUI RPCs cross HTTPS reverse proxies that can return
 *      502/503/504 (or drop the fetch) while the desktop server still finishes
 *      the IPC call. This gate pins the renderer transport's reconnect path:
 *      every call carries an rpcId, transient POST failures recover through
 *      GET /api/rpc/result/:id, binary/download finalization is identical on
 *      both paths, and terminal auth/4xx/5xx paths stay fail-fast.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/web/webRpcResilience.selfcheck.mjs
 */
import assert from 'node:assert/strict'

import {
  getWebConnectionState,
  ipcRenderer,
  onWebLinkNotice,
  setWebRpcPollConfigForTest,
} from './webIpcClient.ts'
import { encodeWebRpcValue } from './webRpcCodec.ts'

const originalFetch = globalThis.fetch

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
    const message = err && err.message ? err.message : String(err)
    failures.push(`${name}: ${message}`)
    console.log(`FAIL  ${name}: ${message}`)
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function installFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url)
    calls.push({ path, init })
    return handler(path, init, calls)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch
    },
  }
}

function fastPollConfig() {
  setWebRpcPollConfigForTest({ initialDelayMs: 2, maxDelayMs: 8, maxWaitMs: 5000 })
}

// 1. rpcId generation and forwarding.
await check('(1) ipcRenderer.invoke sends well-formed rpcId + channel', async () => {
  const stub = installFetch(async (path) => {
    if (path !== '/api/rpc') throw new Error(`unexpected path ${path}`)
    return jsonResponse({ ok: true, result: 'pong', downloads: [] })
  })
  try {
    const result = await ipcRenderer.invoke('test:echo', 'hello')
    assert.equal(result, 'pong')
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].init.method, 'POST')
    const body = JSON.parse(stub.calls[0].init.body)
    assert.equal(body.channel, 'test:echo')
    assert.deepEqual(body.args, ['hello'])
    assert.match(body.rpcId, /^[A-Za-z0-9_-]{8,128}$/)
  } finally {
    stub.restore()
  }
})

// 2. 502 POST recovers pending -> pending -> done, decoding binary and notice.
await check('(2) POST 502 polls pending -> pending -> done with binary + download notice', async () => {
  fastPollConfig()
  const notices = []
  const offNotice = onWebLinkNotice((notice) => notices.push(notice))
  let rpcId = ''
  let pollCount = 0
  const stub = installFetch(async (path, init) => {
    if (path === '/api/rpc') {
      const body = JSON.parse(init.body)
      rpcId = body.rpcId
      return new Response('bad gateway', { status: 502 })
    }
    if (rpcId && path === `/api/rpc/result/${encodeURIComponent(rpcId)}`) {
      assert.equal(init.method, 'GET')
      assert.equal(init.credentials, 'same-origin')
      pollCount += 1
      if (pollCount < 3) return jsonResponse({ ok: true, status: 'pending' })
      const payload = encodeWebRpcValue({
        ok: true,
        result: { label: 'recovered', bin: new Uint8Array([1, 2, 3]) },
        downloads: [{ token: 'tok-resilience-recover', fileName: 'report.txt' }],
      })
      return jsonResponse({ ok: true, status: 'done', payload })
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    const result = await ipcRenderer.invoke('test:slow')
    assert.equal(result.label, 'recovered')
    assert.ok(result.bin instanceof Uint8Array)
    assert.deepEqual([...result.bin], [1, 2, 3])
    assert.equal(pollCount, 3)
    assert.equal(stub.calls.filter((c) => c.path.startsWith('/api/rpc/result/')).length, 3)
    assert.ok(
      notices.some(
        (notice) =>
          notice.kind === 'download' &&
          notice.url.includes('tok-resilience-recover') &&
          notice.filename === 'report.txt',
      ),
      `expected download notice, got ${JSON.stringify(notices)}`,
    )
  } finally {
    stub.restore()
    offNotice()
    setWebRpcPollConfigForTest(null)
  }
})

// 3. Network rejection on POST recovers through GET result.
await check('(3) POST network TypeError recovers via GET /api/rpc/result/:id', async () => {
  fastPollConfig()
  let rpcId = ''
  const stub = installFetch(async (path, init) => {
    if (path === '/api/rpc') {
      const body = JSON.parse(init.body)
      rpcId = body.rpcId
      throw new TypeError('fetch failed')
    }
    if (rpcId && path === `/api/rpc/result/${encodeURIComponent(rpcId)}`) {
      const payload = encodeWebRpcValue({
        ok: true,
        result: { recovered: 'network' },
        downloads: [],
      })
      return jsonResponse({ ok: true, status: 'done', payload })
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    const result = await ipcRenderer.invoke('test:network')
    assert.equal(result.recovered, 'network')
    assert.equal(stub.calls.length, 2)
    assert.equal(stub.calls[0].path, '/api/rpc')
    assert.equal(stub.calls[1].path, `/api/rpc/result/${encodeURIComponent(rpcId)}`)
  } finally {
    stub.restore()
    setWebRpcPollConfigForTest(null)
  }
})

// 4. Unknown job on the server surfaces the original proxy error.
await check('(4) GET result 404 rethrows original Web RPC HTTP 502 error', async () => {
  fastPollConfig()
  let polled = false
  const stub = installFetch(async (path) => {
    if (path === '/api/rpc') return new Response('bad gateway', { status: 502 })
    if (path.startsWith('/api/rpc/result/')) {
      polled = true
      return jsonResponse({ ok: false, error: 'RPC result not found' }, 404)
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    let caught = null
    try {
      await ipcRenderer.invoke('test:missing')
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof Error, 'expected an Error')
    assert.equal(caught.message, 'Web RPC HTTP 502')
    assert.equal(polled, true)
  } finally {
    stub.restore()
    setWebRpcPollConfigForTest(null)
  }
})

// 5. Non-transient 500 must fail immediately without polling.
await check('(5) POST 500 fails immediately without polling /api/rpc/result/', async () => {
  const stub = installFetch(async (path) => {
    if (path === '/api/rpc') return new Response('boom', { status: 500 })
    throw new Error(`unexpected poll ${path}`)
  })
  try {
    let caught = null
    try {
      await ipcRenderer.invoke('test:boom')
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof Error, 'expected an Error')
    assert.equal(caught.message, 'Web RPC HTTP 500')
    assert.equal(stub.calls.length, 1)
    assert.ok(!stub.calls.some((c) => c.path.startsWith('/api/rpc/result/')))
  } finally {
    stub.restore()
  }
})

// 7. HTTP 200 with whitespace-only keepalive body recovers via GET result.
await check('(7) POST 200 whitespace-only keepalive body recovers via GET /api/rpc/result/:id', async () => {
  fastPollConfig()
  let rpcId = ''
  const stub = installFetch(async (path, init) => {
    if (path === '/api/rpc') {
      const body = JSON.parse(init.body)
      rpcId = body.rpcId
      return new Response('   ', { status: 200 })
    }
    if (rpcId && path === `/api/rpc/result/${encodeURIComponent(rpcId)}`) {
      const payload = encodeWebRpcValue({
        ok: true,
        result: { recovered: 'whitespace' },
        downloads: [],
      })
      return jsonResponse({ ok: true, status: 'done', payload })
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    const result = await ipcRenderer.invoke('test:whitespace-drop')
    assert.equal(result.recovered, 'whitespace')
    assert.equal(stub.calls.length, 2)
    assert.equal(stub.calls[1].path, `/api/rpc/result/${encodeURIComponent(rpcId)}`)
  } finally {
    stub.restore()
    setWebRpcPollConfigForTest(null)
  }
})

// 8. HTTP 200 whose stream body reset mid-keepalive recovers via GET result.
await check('(8) POST 200 body stream reset recovers via GET /api/rpc/result/:id', async () => {
  fastPollConfig()
  let rpcId = ''
  const stub = installFetch(async (path, init) => {
    if (path === '/api/rpc') {
      const body = JSON.parse(init.body)
      rpcId = body.rpcId
      return {
        ok: true,
        status: 200,
        async text() {
          throw new TypeError('stream reset mid-keepalive')
        },
      }
    }
    if (rpcId && path === `/api/rpc/result/${encodeURIComponent(rpcId)}`) {
      const payload = encodeWebRpcValue({
        ok: true,
        result: { recovered: 'stream-reset' },
        downloads: [],
      })
      return jsonResponse({ ok: true, status: 'done', payload })
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    const result = await ipcRenderer.invoke('test:stream-reset')
    assert.equal(result.recovered, 'stream-reset')
    assert.equal(stub.calls.length, 2)
    assert.equal(stub.calls[1].path, `/api/rpc/result/${encodeURIComponent(rpcId)}`)
  } finally {
    stub.restore()
    setWebRpcPollConfigForTest(null)
  }
})

// 6. Polled 401 transitions the connection to unauthorized.
await check('(6) GET result 401 marks connection unauthorized and throws E_WEB_UNAUTHORIZED', async () => {
  fastPollConfig()
  const stub = installFetch(async (path) => {
    if (path === '/api/rpc') return new Response('bad gateway', { status: 502 })
    if (path.startsWith('/api/rpc/result/')) {
      return jsonResponse({ ok: false, error: 'Unauthorized' }, 401)
    }
    throw new Error(`unexpected path ${path}`)
  })
  try {
    let caught = null
    try {
      await ipcRenderer.invoke('test:unauthorized')
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof Error, 'expected an Error')
    assert.equal(caught.code, 'E_WEB_UNAUTHORIZED')
    assert.equal(caught.message, 'WebUI unauthorized')
    assert.equal(getWebConnectionState(), 'unauthorized')
  } finally {
    stub.restore()
    setWebRpcPollConfigForTest(null)
  }
})

console.log(`webRpcResilience.selfcheck: ${passed}/${passed + failed} checks passed`)
if (failed > 0) {
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
