#!/usr/bin/env node
/**
 * webAuth.selfcheck — token, signed session cookie, Origin and login limiter gates.
 *
 * Run: node --import tsx apps/desktop/src/main/web/webAuth.selfcheck.mjs
 *
 * The negative controls are cross-origin POST/WS rejection, tampered/expired
 * cookies and the 10-failure sliding-window 429 response.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initWebAuth } from './webAuth.ts'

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

const root = mkdtempSync(join(tmpdir(), 'fatiao-webauth-'))
const savedToken = process.env.FATIAO_WEB_TOKEN
const savedOrigins = process.env.FATIAO_WEB_ALLOWED_ORIGINS
try {
  delete process.env.FATIAO_WEB_TOKEN
  delete process.env.FATIAO_WEB_ALLOWED_ORIGINS

  const dataRoot = join(root, 'data')
  const auth = initWebAuth(dataRoot)
  const tokenFile = join(dataRoot, '.web-token')
  check('generates a 32-byte hex token', /^[0-9a-f]{64}$/.test(auth.token))
  check('reports generated=true on first boot', auth.generated === true)
  check('persists token at mode 0600', existsSync(tokenFile) && (statSync(tokenFile).mode & 0o777) === 0o600)
  check('persisted token matches returned token', readFileSync(tokenFile, 'utf8').trim() === auth.token)
  check('tokenFilePath points at .web-token', auth.tokenFilePath === tokenFile)

  const restarted = initWebAuth(dataRoot)
  check('second boot reuses token (generated=false)', restarted.generated === false && restarted.token === auth.token)
  check('verifyToken accepts exact token', restarted.verifyToken(auth.token) === true)
  check('verifyToken rejects wrong/short/empty tokens', !restarted.verifyToken('x') && !restarted.verifyToken(auth.token + 'x') && !restarted.verifyToken(auth.token.slice(0, -1)) && !restarted.verifyToken(''))

  const envAuth = initWebAuth(join(root, 'env-data'), 'explicit-env-token')
  check('envToken override is used without creating a file', envAuth.token === 'explicit-env-token' && envAuth.generated === false && !existsSync(join(root, 'env-data', '.web-token')))

  const cookieHeader = restarted.createSessionCookie(false)
  check('cookie has HttpOnly/SameSite=Lax/Path=/', /HttpOnly/.test(cookieHeader) && /SameSite=Lax/.test(cookieHeader) && /Path=\//.test(cookieHeader))
  check('non-TLS cookie omits Secure', !/;\s*Secure/.test(cookieHeader))
  check('TLS cookie includes Secure', /;\s*Secure/.test(restarted.createSessionCookie(true)))
  const cookiePair = cookieHeader.split(';')[0]
  const cookieValue = cookiePair.slice('fatiao_session='.length)
  check('signed cookie payload is v1.<exp>.<nonce>.<sig>', /^v1\.\d+\.[0-9a-f]+\.[0-9a-f]{64}$/.test(cookieValue))
  const payloadParts = cookieValue.split('.')
  const expMs = Number(payloadParts[1])
  check('cookie TTL is 7 days', Math.abs(expMs - Date.now() - 7 * 24 * 60 * 60 * 1000) < 5000)
  check('verifySessionCookie accepts issued cookie', restarted.verifySessionCookie(cookieValue) === true)
  check('expired cookie is rejected', restarted.verifySessionCookie(cookieValue, Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000) === false)
  const tamperedCookie = cookieValue.slice(0, -1) + (cookieValue.endsWith('0') ? '1' : '0')
  check('tampered cookie signature is rejected (negative control)', restarted.verifySessionCookie(tamperedCookie) === false)
  const tamperedExp = `v1.${Date.now() + 999999999}.${payloadParts[2]}.${payloadParts[3]}`
  check('tampered cookie payload is rejected', restarted.verifySessionCookie(tamperedExp) === false)

  const cookieReq = { method: 'GET', headers: { cookie: `other=1; ${cookiePair}; another=2` } }
  check('request with valid cookie authenticates', restarted.isAuthenticated(cookieReq) === true)
  const bearerReq = { method: 'GET', headers: { authorization: `Bearer ${restarted.token}` } }
  check('request with Bearer token authenticates', restarted.isAuthenticated(bearerReq) === true)
  check('request with bad cookie/Bearer is rejected', !restarted.isAuthenticated({ method: 'GET', headers: { cookie: 'fatiao_session=bad' } }) && !restarted.isAuthenticated({ method: 'GET', headers: { authorization: 'Bearer nope' } }))

  const secureReq = { headers: { 'x-forwarded-proto': 'https' } }
  check('x-forwarded-proto=https selects Secure cookies', restarted.shouldUseSecureCookie(secureReq) === true)

  // Origin defense
  check('GET with cross-origin header is allowed (not state-changing)', restarted.isAllowedOrigin({ method: 'GET', headers: { origin: 'https://evil.example', host: 'app.local:8080' } }) === true)
  check('POST same host origin is allowed', restarted.isAllowedOrigin({ method: 'POST', headers: { origin: 'http://app.local:8080', host: 'app.local:8080' } }) === true)
  check('POST cross-origin is rejected (negative control)', restarted.isAllowedOrigin({ method: 'POST', headers: { origin: 'https://evil.example', host: 'app.local:8080' } }) === false)
  check('X-Forwarded-Host participates in Origin match', restarted.isAllowedOrigin({ method: 'POST', headers: { origin: 'https://public.example', host: '127.0.0.1:8080', 'x-forwarded-host': 'public.example' } }) === true)
  check('WebSocket upgrade with cross-origin Origin is rejected', restarted.isAllowedOrigin({ method: 'GET', headers: { upgrade: 'websocket', origin: 'https://evil.example', host: 'app.local:8080' } }, true) === false)
  check('WebSocket upgrade without Origin is allowed', restarted.isAllowedOrigin({ method: 'GET', headers: { upgrade: 'websocket', host: 'app.local:8080' } }, true) === true)
  check('null Origin is rejected', restarted.isAllowedOrigin({ method: 'POST', headers: { origin: 'null', host: 'app.local:8080' } }) === false)

  process.env.FATIAO_WEB_ALLOWED_ORIGINS = 'https://trusted.example, https://other.example'
  check('allowlisted cross-origin is accepted', restarted.isAllowedOrigin({ method: 'POST', headers: { origin: 'https://trusted.example', host: 'app.local:8080' } }) === true)
  delete process.env.FATIAO_WEB_ALLOWED_ORIGINS

  // Per-IP sliding-window limiter (10 failures / 5 minutes → 429)
  const ip = '203.0.113.9'
  for (let i = 0; i < 9; i++) restarted.recordFailedLogin(ip, 1_000_000 + i)
  check('9 failures stay under the limit', restarted.checkRateLimit(ip, 1_000_010).allowed === true)
  restarted.recordFailedLogin(ip, 1_000_011)
  const limited = restarted.checkRateLimit(ip, 1_000_012)
  check('10th failure triggers HTTP 429 block', limited.allowed === false && limited.retryAfterSec >= 1 && limited.retryAfterSec <= 300, JSON.stringify(limited))
  restarted.recordSuccessfulLogin(ip)
  check('successful login resets the limiter', restarted.checkRateLimit(ip, 1_000_013).allowed === true)
} catch (err) {
  failed++
  console.error('  FAIL unexpected error —', err && err.stack ? err.stack : String(err))
} finally {
  if (savedToken === undefined) delete process.env.FATIAO_WEB_TOKEN
  else process.env.FATIAO_WEB_TOKEN = savedToken
  if (savedOrigins === undefined) delete process.env.FATIAO_WEB_ALLOWED_ORIGINS
  else process.env.FATIAO_WEB_ALLOWED_ORIGINS = savedOrigins
  rmSync(root, { recursive: true, force: true })
}

console.log(`webAuth.selfcheck: ${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
