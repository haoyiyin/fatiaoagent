#!/usr/bin/env node
/**
 * webServerEntry.selfcheck — real-process pure-Node WebUI server smoke gate.
 *
 * Run: node --import tsx apps/desktop/src/main/web/webServerEntry.selfcheck.mjs
 *
 * WHY THIS GATE EXISTS: it proves the FULL Fatiao main process boots under
 * plain Node.js (no Electron, no Xvfb) from out/web/server.cjs, serves the
 * authenticated RPC surface over real HTTP/WS, keeps Chromium lazy until a
 * feature actually needs CDP, writes private key/token files at 0600 and shuts
 * down cleanly with exit code 0.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const Ws = require('ws')

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../../../..')
const desktopRoot = resolve(repoRoot, 'apps/desktop')
const serverEntry = resolve(desktopRoot, 'out/web/server.cjs')
const buildScript = resolve(desktopRoot, 'scripts/build-web-server.mjs')
const serverEntrySource = readFileSync(resolve(here, 'webServerEntry.ts'), 'utf8')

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode })
      return
    }
    const timer = setTimeout(() => resolveExit(null), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolveExit({ code, signal })
    })
  })
}

if (!existsSync(serverEntry)) {
  console.log('[webServerEntry.selfcheck] out/web/server.cjs missing; building…')
  const build = spawnSync(process.execPath, [buildScript], {
    cwd: desktopRoot,
    encoding: 'utf8',
  })
  if (build.status !== 0) {
    console.error(build.stdout || '')
    console.error(build.stderr || '')
    console.error(`[webServerEntry.selfcheck] build failed with status ${build.status}`)
    process.exit(1)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-web-server-entry-'))
const dataRoot = join(root, 'data')
const rendererDir = join(root, 'renderer')
const readyFile = join(root, 'ready.json')
mkdirSync(rendererDir, { recursive: true })
writeFileSync(join(rendererDir, 'index.html'), '<!doctype html><title>fatiao-web</title>')

let child = null
let childLog = ''
let wsClient = null

try {
  const childEnv = {
    ...process.env,
    FATIAO_WEB_HOST: '127.0.0.1',
    FATIAO_WEB_PORT: '0',
    FATIAO_WEB_READY_FILE: readyFile,
    FATIAO_DATA_ROOT: dataRoot,
    FATIAO_WEB_RENDERER_DIR: rendererDir,
  }
  delete childEnv.FATIAO_WEB_TOKEN
  delete childEnv.FATIAO_MASTER_KEY
  delete childEnv.FATIAO_WEB_PRINT_TOKEN
  delete childEnv.FATIAO_CHROMIUM_PATH

  child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => {
    childLog += d.toString()
  })
  child.stderr.on('data', (d) => {
    childLog += d.toString()
  })

  const readyDeadline = Date.now() + 15_000
  while (!existsSync(readyFile) && Date.now() < readyDeadline) {
    if (child.exitCode !== null) break
    await sleep(50)
  }
  if (!existsSync(readyFile)) {
    check('server becomes ready within 15s', false, childLog.slice(-2000))
    throw new Error('ready file was not written')
  }

  const info = JSON.parse(readFileSync(readyFile, 'utf8'))
  check(
    'webServerEntry.ts marks FATIAO_RUNTIME as web before host boot',
    /process\.env\.FATIAO_RUNTIME\s*=\s*['"]web['"]/.test(serverEntrySource),
  )
  const base = info.url
  const port = info.port
  const tokenFile = join(dataRoot, '.web-token')
  const masterKeyFile = join(dataRoot, '.master.key')
  check(
    'ready file reports host/port/url/tokenFilePath',
    info.host === '127.0.0.1' &&
      Number.isInteger(port) &&
      port > 0 &&
      base === `http://127.0.0.1:${port}` &&
      info.tokenFilePath === tokenFile,
    JSON.stringify(info),
  )

  const token = readFileSync(tokenFile, 'utf8').trim()
  check('auto-generated web token is 64 hex chars', /^[0-9a-f]{64}$/.test(token))

  async function request(path, opts = {}) {
    const headers = { ...(opts.headers || {}) }
    if (opts.cookie) headers.cookie = opts.cookie
    let body = opts.body
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(opts.json)
    }
    return await fetch(`${base}${path}`, {
      method: opts.method || 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(20_000),
    })
  }

  // 1. health + lazy Chromium
  const healthRes = await request('/api/health')
  const health = await healthRes.json()
  check(
    '1 /api/health returns 200 { ok:true, runtime:web }',
    healthRes.status === 200 && health.ok === true && health.runtime === 'web',
    JSON.stringify(health),
  )
  check(
    '1 Chromium did NOT eagerly start on boot (running:false, activeTargets:0)',
    health.chromium &&
      health.chromium.running === false &&
      health.chromium.activeTargets === 0 &&
      typeof health.chromium.available === 'boolean',
    JSON.stringify(health.chromium),
  )

  // 2. unauthenticated RPC rejected
  const unauth = await request('/api/rpc', {
    method: 'POST',
    json: { channel: 'settings:get', args: [] },
  })
  check('2 unauthenticated POST /api/rpc returns 401', unauth.status === 401, `status=${unauth.status}`)

  // 3. login
  const loginRes = await request('/api/auth/login', {
    method: 'POST',
    json: { token },
  })
  const setCookie = loginRes.headers.get('set-cookie') || ''
  check(
    '3 POST /api/auth/login returns 200 + Set-Cookie',
    loginRes.status === 200 && setCookie.includes('fatiao_session='),
    `status=${loginRes.status} set-cookie=${setCookie.slice(0, 60)}`,
  )
  const cookie = setCookie.split(';')[0]
  if (!cookie) throw new Error('login did not issue a session cookie')

  async function rpc(channel, args = []) {
    const res = await request('/api/rpc', {
      method: 'POST',
      cookie,
      json: { channel, args },
    })
    const body = await res.json()
    return { status: res.status, body }
  }

  // 4. Real host IPC calls over authenticated /api/rpc
  {
    const r = await rpc('settings:get', [])
    check(
      '4 settings:get returns valid settings object',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        r.body.result.value &&
        typeof r.body.result.value === 'object',
      JSON.stringify(r.body).slice(0, 500),
    )
  }
  {
    const r = await rpc('session:listIndex', [])
    const value = r.body.result && r.body.result.value
    check(
      '4 session:listIndex returns ok / array',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        value &&
        Array.isArray(value.entries),
      JSON.stringify(r.body).slice(0, 500),
    )
  }
  {
    const r = await rpc('bots:list', [])
    const bots = r.body.result && r.body.result.value
    check(
      '4 bots:list returns default bot (id: default)',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        Array.isArray(bots) &&
        bots.some((b) => b && b.id === 'default'),
      JSON.stringify(r.body).slice(0, 500),
    )
  }
  {
    const r = await rpc('modelAuth:listProviders', [{ query: '' }])
    const providers = r.body.result && r.body.result.value && r.body.result.value.providers
    check(
      '4 modelAuth:listProviders returns provider list',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        Array.isArray(providers) &&
        providers.length > 0,
      JSON.stringify(r.body).slice(0, 500),
    )
  }
  {
    const r = await rpc('plugins:list', [])
    const plugins = r.body.result && r.body.result.value
    check(
      '4 plugins:list returns plugins list',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        Array.isArray(plugins),
      JSON.stringify(r.body).slice(0, 300),
    )
  }
  {
    const r = await rpc('skills:list', [])
    const skills = r.body.result && r.body.result.value
    check(
      '4 skills:list returns skills list',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        Array.isArray(skills),
      JSON.stringify(r.body).slice(0, 300),
    )
  }
  {
    const r = await rpc('desktopView:getState', [])
    const state = r.body.result && r.body.result.value
    check(
      '4 desktopView:getState returns valid state',
      r.status === 200 &&
        r.body.ok === true &&
        r.body.result &&
        r.body.result.ok === true &&
        state &&
        typeof state === 'object' &&
        typeof state.status === 'string',
      JSON.stringify(r.body).slice(0, 300),
    )
  }

  // 5. private key / token file permissions
  check(
    '5 <dataRoot>/.master.key exists with mode 0600',
    existsSync(masterKeyFile) && (statSync(masterKeyFile).mode & 0o777) === 0o600,
    existsSync(masterKeyFile) ? (statSync(masterKeyFile).mode & 0o777).toString(8) : 'missing',
  )
  check(
    '5 <dataRoot>/.web-token exists with mode 0600',
    existsSync(tokenFile) && (statSync(tokenFile).mode & 0o777) === 0o600,
    existsSync(tokenFile) ? (statSync(tokenFile).mode & 0o777).toString(8) : 'missing',
  )

  // 6. authenticated WS /api/events upgrades cleanly
  await new Promise((resolveWs, rejectWs) => {
    const url = `${base.replace(/^http:/, 'ws:')}/api/events`
    const ws = new Ws(url, { headers: { Cookie: cookie } })
    wsClient = ws
    const timer = setTimeout(() => rejectWs(new Error('WS open timeout')), 15_000)
    ws.once('open', () => {
      clearTimeout(timer)
      resolveWs()
    })
    ws.once('error', (err) => {
      clearTimeout(timer)
      rejectWs(err)
    })
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      rejectWs(new Error(`unexpected WS response ${res.statusCode}`))
    })
  })
  check(
    '6 WS /api/events connects cleanly with cookie (HTTP 101)',
    wsClient.readyState === 1,
  )
  check(
    'no steamclient.so dlopen spam in live server log',
    !childLog.includes('steamclient.so'),
    childLog.includes('steamclient.so') ? childLog.slice(-1000) : '',
  )
  try {
    wsClient.close()
  } catch {
    // ignore close race
  }

  // 7. SIGTERM exits cleanly with code 0 within 8s
  const exitPromise = waitForExit(child, 8000)
  child.kill('SIGTERM')
  const exitResult = await exitPromise
  check(
    '7 SIGTERM exits cleanly within 8s with exit code 0',
    exitResult !== null && exitResult.code === 0 && exitResult.signal === null,
    exitResult ? `code=${exitResult.code} signal=${exitResult.signal}` : 'timed out after 8s',
  )
  if (failed > 0) {
    console.error('[webServerEntry.selfcheck] child log tail:\n' + childLog.slice(-3000))
  }
} catch (err) {
  failed++
  console.error('  FAIL unexpected error —', err && err.stack ? err.stack : String(err))
  if (childLog) console.error('[webServerEntry.selfcheck] child log tail:\n' + childLog.slice(-3000))
} finally {
  try {
    wsClient?.terminate?.()
  } catch {
    // ignore
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
  rmSync(root, { recursive: true, force: true })
}

console.log(`webServerEntry.selfcheck: ${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
