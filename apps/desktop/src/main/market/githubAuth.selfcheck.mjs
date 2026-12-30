#!/usr/bin/env node
/**
 * githubAuth selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/githubAuth.selfcheck.mjs
 *
 * Pins GitHub Device Flow start/poll states, sealed token storage (never
 * plaintext, never returned in status), client-id resolution order, and
 * disconnect cleanup. All network traffic is injected/mock: fully offline.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-github-auth-selfcheck-'))
const savedEnv = process.env['FATIAO_GITHUB_MARKET_CLIENT_ID']
delete process.env['FATIAO_GITHUB_MARKET_CLIENT_ID']

const auth = await import('./githubAuth.ts')
const secretBox = await import('../agent/credentials/secretBox.ts')

let checks = 0
function check(label, cond, detail) {
  assert.ok(cond, `${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  checks++
  console.log(`  ok  ${label}`)
}
async function expectReject(label, fn, expectedCode) {
  try {
    await fn()
    assert.fail(`${label}: did not reject`)
  } catch (err) {
    if (err && err.code === 'ERR_ASSERTION') throw err
    check(`${label} rejects ${expectedCode}`, err?.fatiaoCode === expectedCode, {
      code: err?.fatiaoCode,
      message: err?.message,
    })
  }
}
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

function installTestSealer() {
  secretBox.setSecretBackendForTest({
    available: () => true,
    encrypt: (plain) => Buffer.from(`SEALED:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (sealed) => {
      const text = sealed.toString('utf8')
      if (!text.startsWith('SEALED:')) throw new Error('not sealed')
      return Buffer.from(text.slice('SEALED:'.length), 'base64').toString('utf8')
    },
  })
}

try {
  installTestSealer()

  // 1. Missing client id fails closed.
  await expectReject(
    'start without client id',
    () => auth.startGitHubDeviceFlow(dataRoot, { fetch: async () => jsonResponse({}) }),
    'E_MARKET_GITHUB_CLIENT_ID_MISSING',
  )
  await expectReject(
    'start with malformed client id',
    () => auth.startGitHubDeviceFlow(dataRoot, { clientId: 'bad id', fetch: async () => jsonResponse({}) }),
    'E_MARKET_GITHUB_CLIENT_ID_MISSING',
  )
  check('missing client id leaves no auth config behind', !existsSync(auth.githubAuthFilePath(dataRoot)))

  // 2. Device flow start persists clientId metadata and posts expected form.
  const clientId = 'selfcheckclient123'
  const calls = []
  const mockFetch = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, method: init.method ?? 'GET', headers: init.headers, body: init.body })
    if (href === auth.GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'device-code-1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      })
    }
    if (href === auth.GITHUB_ACCESS_TOKEN_URL) {
      const body = String(init.body ?? '')
      if (body.includes('device_code=pending-code')) return jsonResponse({ error: 'authorization_pending' })
      if (body.includes('device_code=slow-code')) return jsonResponse({ error: 'slow_down', interval: 17 })
      if (body.includes('device_code=expired-code')) return jsonResponse({ error: 'expired_token' })
      if (body.includes('device_code=denied-code')) return jsonResponse({ error: 'access_denied' })
      if (body.includes('device_code=good-code')) {
        return jsonResponse({
          access_token: 'gho_verysecrettokenvalue1234567890',
          token_type: 'bearer',
          scope: 'public_repo',
        })
      }
      return jsonResponse({ error: 'bad_verification_code' })
    }
    if (href === 'https://api.github.com/user') {
      return jsonResponse({
        login: 'octocat',
        name: 'The Octocat',
        avatar_url: 'https://avatars.githubusercontent.com/u/1',
      })
    }
    return jsonResponse({ message: 'not found' }, 404)
  }

  const started = await auth.startGitHubDeviceFlow(dataRoot, { clientId, fetch: mockFetch })
  check('device start returns user/device codes and verification URL', {
    deviceCode: started.deviceCode,
    userCode: started.userCode,
    verificationUri: started.verificationUri,
    expiresIn: started.expiresIn,
    interval: started.interval,
  }.deviceCode === 'device-code-1' && started.userCode === 'ABCD-EFGH' && started.verificationUri === 'https://github.com/login/device' && started.expiresIn === 900 && started.interval === 5)
  const startCall = calls.find((c) => c.url === auth.GITHUB_DEVICE_CODE_URL)
  check('device start posts client_id and scope=public_repo with JSON Accept', Boolean(startCall) && startCall.method === 'POST' && startCall.body.includes(`client_id=${clientId}`) && startCall.body.includes('scope=public_repo') && startCall.headers.Accept === 'application/json')
  const rawAfterStart = readFileSync(auth.githubAuthFilePath(dataRoot), 'utf-8')
  check('start persists non-secret clientId metadata only', JSON.parse(rawAfterStart).clientId === clientId && !rawAfterStart.includes('gho_'))
  check('status reports clientId configured before connection', auth.getGitHubAuthStatus(dataRoot).clientIdConfigured === true && auth.getGitHubAuthStatus(dataRoot).effectiveClientId === clientId)

  // 3. Poll state mapping.
  const pending = await auth.pollGitHubDeviceFlow(dataRoot, {
    deviceCode: 'pending-code',
    clientId,
    fetch: mockFetch,
  })
  check('poll authorization_pending -> pending', pending.status === 'pending')
  const slow = await auth.pollGitHubDeviceFlow(dataRoot, { deviceCode: 'slow-code', clientId, fetch: mockFetch })
  check('poll slow_down carries interval', slow.status === 'slow_down' && slow.interval === 17)
  const expired = await auth.pollGitHubDeviceFlow(dataRoot, { deviceCode: 'expired-code', clientId, fetch: mockFetch })
  check('poll expired_token -> expired', expired.status === 'expired')
  const denied = await auth.pollGitHubDeviceFlow(dataRoot, { deviceCode: 'denied-code', clientId, fetch: mockFetch })
  check('poll access_denied -> denied', denied.status === 'denied')

  // 4. Authorized flow seals token, stores profile, never returns token.
  const authorized = await auth.pollGitHubDeviceFlow(dataRoot, {
    deviceCode: 'good-code',
    clientId,
    fetch: mockFetch,
    now: () => 1700000000000,
  })
  check('poll access_token -> authorized with profile status', authorized.status === 'authorized' && authorized.auth.connected === true && authorized.auth.login === 'octocat' && authorized.auth.name === 'The Octocat' && authorized.auth.avatarUrl === 'https://avatars.githubusercontent.com/u/1' && authorized.auth.scope === 'public_repo')
  check('authorized status never contains raw token', !JSON.stringify(authorized).includes('gho_verysecrettokenvalue1234567890'))
  const rawAuth = readFileSync(auth.githubAuthFilePath(dataRoot), 'utf-8')
  const storedDoc = JSON.parse(rawAuth)
  check('auth file stores sealed token blob, not plaintext', storedDoc.tokenBlob.startsWith('v1:') && !rawAuth.includes('gho_verysecrettokenvalue1234567890'))
  check('getGitHubAccessToken decrypts sealed token', auth.getGitHubAccessToken(dataRoot) === 'gho_verysecrettokenvalue1234567890')
  const status = auth.getGitHubAuthStatus(dataRoot)
  check('auth status never returns token', status.connected === true && status.login === 'octocat' && !JSON.stringify(status).includes('gho_verysecrettokenvalue1234567890'))
  const userCall = calls.find((c) => c.url === 'https://api.github.com/user')
  check('user lookup uses Bearer token + fatiao-agent UA + GitHub Accept', Boolean(userCall) && userCall.headers.Authorization === 'Bearer gho_verysecrettokenvalue1234567890' && userCall.headers['User-Agent'] === 'fatiao-agent' && userCall.headers.Accept === 'application/vnd.github+json')

  // 5. Poll resolves persisted clientId when no arg/env is provided.
  delete process.env['FATIAO_GITHUB_MARKET_CLIENT_ID']
  const envCalls = []
  const envFetch = async (url, init = {}) => {
    envCalls.push(String(url))
    if (String(url) === auth.GITHUB_ACCESS_TOKEN_URL) {
      check('persisted clientId used for poll', String(init.body).includes(`client_id=${clientId}`))
      return jsonResponse({ error: 'authorization_pending' })
    }
    return jsonResponse({}, 404)
  }
  const persistedPoll = await auth.pollGitHubDeviceFlow(dataRoot, { deviceCode: 'pending-code', fetch: envFetch })
  check('poll succeeds using persisted clientId', persistedPoll.status === 'pending' && envCalls.length === 1)

  // 6. Env clientId overrides persisted config.
  process.env['FATIAO_GITHUB_MARKET_CLIENT_ID'] = 'envclientid999'
  const envStatus = auth.getGitHubAuthStatus(dataRoot)
  check('env FATIAO_GITHUB_MARKET_CLIENT_ID resolves effective client id', envStatus.effectiveClientId === 'envclientid999')
  delete process.env['FATIAO_GITHUB_MARKET_CLIENT_ID']

  // 7. Disconnect deletes the auth file cleanly and clears connection/token.
  auth.disconnectGitHubAuth(dataRoot)
  check('disconnect removes auth config file', !existsSync(auth.githubAuthFilePath(dataRoot)))
  const afterDisconnect = auth.getGitHubAuthStatus(dataRoot)
  check('after disconnect status is not connected and token missing', afterDisconnect.connected === false && afterDisconnect.login === undefined && auth.getGitHubAccessToken(dataRoot) === undefined)

  // 8. Corrupt auth config fails closed (status disconnected, token undefined).
  mkdirSync(dirname(auth.githubAuthFilePath(dataRoot)), { recursive: true })
  writeFileSync(auth.githubAuthFilePath(dataRoot), '{not json', 'utf-8')
  check('corrupt auth file fails closed on read', auth.getGitHubAuthStatus(dataRoot).connected === false && auth.getGitHubAccessToken(dataRoot) === undefined)
} finally {
  secretBox.setSecretBackendForTest(null)
  if (savedEnv === undefined) delete process.env['FATIAO_GITHUB_MARKET_CLIENT_ID']
  else process.env['FATIAO_GITHUB_MARKET_CLIENT_ID'] = savedEnv
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(`\nPASSED (${checks} assertions)`)
