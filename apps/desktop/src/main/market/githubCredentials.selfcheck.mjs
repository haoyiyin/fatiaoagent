#!/usr/bin/env node
/**
 * githubCredentials selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/githubCredentials.selfcheck.mjs
 *
 * Why this gate exists: Community Market publishing no longer owns a GitHub
 * OAuth token; it borrows one from the ACTIVE bot's encrypted Credentials vault.
 * That makes three things security boundaries:
 *
 *   1. "Is this a GitHub credential?" must be decided from metadata only and
 *      must reject lookalike hosts (`evil-github.com`, `github.com.evil.com`),
 *      `login` entries and non-bearer schemes.
 *   2. Listing must never decrypt, so serialized output cannot contain a token,
 *      and one corrupt vault must not hide other bots' credentials.
 *   3. Resolution must be fail-closed per bot: a credential id belonging to
 *      another bot must never decrypt, and no error message may echo a token.
 *
 * Fully offline: every GitHub call is an injected mock `fetch`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-github-credentials-'))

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
    return err
  }
}
function res(status, body, headers = {}) {
  const lower = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  }
}

const secretBox = await import('../agent/credentials/secretBox.ts')
const botsStore = await import('../bots/store.ts')
const vault = await import('../bots/credentials/store.ts')
const github = await import('./githubCredentials.ts')

const TOKEN_A = 'gho_bot_a_publish_token_aaaaaaaaaaa'
const TOKEN_B = 'gho_bot_b_publish_token_bbbbbbbbbbb'

function githubApiKey(overrides = {}) {
  return {
    id: 'cred-1',
    label: 'GitHub Token',
    kind: 'api_key',
    allowedDomains: ['api.github.com', 'github.com'],
    authScheme: 'bearer',
    allowBashEnv: false,
    hasSecret: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

try {
  secretBox.setSecretBackendForTest({
    available: () => true,
    encrypt: (plain) => Buffer.from(`SEALED:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (sealed) => {
      const text = sealed.toString('utf8')
      if (!text.startsWith('SEALED:')) throw new Error('not sealed')
      return Buffer.from(text.slice('SEALED:'.length), 'base64').toString('utf8')
    },
  })

  // ── 1. isGitHubPublishCredential: domain + kind + scheme rules ──────────
  check(
    'api_key bearer scoped to api.github.com is a GitHub credential',
    github.isGitHubPublishCredential(githubApiKey()),
  )
  check(
    'github.com alone is enough',
    github.isGitHubPublishCredential(githubApiKey({ allowedDomains: ['github.com'] })),
  )
  check(
    'wildcard *.github.com is accepted (api.github.com matches)',
    github.isGitHubPublishCredential(githubApiKey({ allowedDomains: ['*.github.com'] })),
  )
  for (const host of ['evil-github.com', 'github.com.evil.com', 'example.com', 'notgithub.com']) {
    check(
      `lookalike host ${host} rejected`,
      github.isGitHubPublishCredential(githubApiKey({ allowedDomains: [host] })) === false,
    )
  }
  check(
    'empty allowedDomains rejected',
    github.isGitHubPublishCredential(githubApiKey({ allowedDomains: [] })) === false,
  )
  check(
    'login credential rejected',
    github.isGitHubPublishCredential({
      id: 'cred-login',
      label: 'GitHub login',
      kind: 'login',
      domains: ['github.com'],
      username: 'octocat',
      hasSecret: true,
      createdAt: 1,
      updatedAt: 1,
    }) === false,
  )
  for (const scheme of ['header', 'basic']) {
    check(
      `authScheme ${scheme} rejected`,
      github.isGitHubPublishCredential(githubApiKey({ authScheme: scheme })) === false,
    )
  }

  // ── 2. Listing: metadata only, per bot, sorted, no secret leakage ───────
  botsStore.createBot(dataRoot, { id: 'bot-b', name: 'Bot B' })
  const defaultOlder = vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'GitHub Token (old)',
    allowedDomains: ['api.github.com', 'github.com'],
    authScheme: 'bearer',
    apiKey: TOKEN_A,
  })
  const defaultNewer = vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'GitHub Token (new)',
    allowedDomains: ['api.github.com'],
    authScheme: 'bearer',
    apiKey: TOKEN_B,
  })
  const botBCred = vault.createBotCredential(dataRoot, 'bot-b', {
    kind: 'api_key',
    label: 'Bot B GitHub',
    allowedDomains: ['github.com'],
    authScheme: 'bearer',
    apiKey: TOKEN_B,
  })
  // Non-GitHub credentials must never show up in the publish chooser.
  vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'OpenAI key',
    allowedDomains: ['api.openai.com'],
    authScheme: 'bearer',
    apiKey: 'sk-should-never-leak',
  })
  vault.createBotCredential(dataRoot, 'bot-b', {
    kind: 'login',
    label: 'Site login',
    domains: ['example.com'],
    username: 'someone',
    password: 'p4ssword-should-never-leak',
  })

  const all = github.listMarketGitHubCredentials(dataRoot)
  check(
    'listing includes every bot and only GitHub publish credentials',
    all.bots.some((b) => b.id === 'default') &&
      all.bots.some((b) => b.id === 'bot-b') &&
      all.credentials.length === 3,
    all,
  )
  check(
    'credentials are sorted by updatedAt desc (tie-break label)',
    all.credentials.every((c, i) => i === 0 || all.credentials[i - 1].updatedAt >= c.updatedAt),
    all.credentials.map((c) => ({ label: c.label, updatedAt: c.updatedAt })),
  )
  check(
    'choice entries carry bot identity, label, domains and authScheme only',
    all.credentials.every(
      (c) =>
        typeof c.botId === 'string' &&
        typeof c.botName === 'string' &&
        typeof c.credentialId === 'string' &&
        typeof c.label === 'string' &&
        Array.isArray(c.allowedDomains) &&
        c.authScheme === 'bearer' &&
        typeof c.updatedAt === 'number',
    ),
    all.credentials,
  )
  const serialized = JSON.stringify(all)
  for (const secret of [TOKEN_A, TOKEN_B, 'sk-should-never-leak', 'p4ssword-should-never-leak']) {
    check(`listing never leaks ${secret.slice(0, 12)}…`, !serialized.includes(secret))
  }
  check(
    'listing never contains ciphertext/sealed fields',
    !serialized.includes('sealedSecret') && !serialized.includes('v1:'),
  )

  const scoped = github.listMarketGitHubCredentials(dataRoot, { botId: 'bot-b' })
  check(
    'bot-scoped listing returns only that bot',
    scoped.bots.length === 1 &&
      scoped.bots[0].id === 'bot-b' &&
      scoped.credentials.length === 1 &&
      scoped.credentials[0].credentialId === botBCred.id,
    scoped,
  )
  check(
    'unknown bot scope returns empty lists (no leak about other bots)',
    JSON.stringify(github.listMarketGitHubCredentials(dataRoot, { botId: 'nope' })) ===
      JSON.stringify({ bots: [], credentials: [] }),
  )
  await expectReject(
    'path-traversal bot id in listing',
    async () => github.listMarketGitHubCredentials(dataRoot, { botId: '../evil' }),
    'E_MARKET_GITHUB_CREDENTIAL_INVALID',
  )

  // A corrupt vault for one bot must not hide the other bots' credentials.
  mkdirSync(join(dataRoot, 'bots', 'bot-b'), { recursive: true })
  writeFileSync(join(dataRoot, 'bots', 'bot-b', 'credentials.enc'), '{not json', 'utf8')
  const afterCorrupt = github.listMarketGitHubCredentials(dataRoot)
  check(
    'corrupt vault for bot-b is skipped without losing default credentials',
    afterCorrupt.credentials.length === 2 &&
      afterCorrupt.credentials.every((c) => c.botId === 'default'),
    afterCorrupt.credentials,
  )
  rmSync(join(dataRoot, 'bots', 'bot-b', 'credentials.enc'), { force: true })
  vault.createBotCredential(dataRoot, 'bot-b', {
    kind: 'api_key',
    label: 'GitHub bot-b restored',
    allowedDomains: ['github.com'],
    authScheme: 'bearer',
    apiKey: TOKEN_B,
  })

  // ── 3. Resolution: per-bot, fail-closed, never echoes the token ─────────
  const resolved = github.resolveBotGitHubToken(dataRoot, 'default', defaultNewer.id)
  check(
    'owner bot credential decrypts to the stored token',
    resolved.token === TOKEN_B && resolved.botId === 'default' && resolved.credentialId === defaultNewer.id && resolved.label === 'GitHub Token (new)',
    { ...resolved, token: '<redacted>' },
  )
  const crossErr = await expectReject(
    'cross-bot credential id',
    async () => github.resolveBotGitHubToken(dataRoot, 'bot-b', defaultNewer.id),
    'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
  )
  check('cross-bot error never echoes other bot secrets', !JSON.stringify(crossErr?.message).includes(TOKEN_B))

  await expectReject(
    'unknown bot',
    async () => github.resolveBotGitHubToken(dataRoot, 'ghost', defaultNewer.id),
    'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
  )
  await expectReject(
    'unsafe bot id',
    async () => github.resolveBotGitHubToken(dataRoot, '../evil', defaultNewer.id),
    'E_MARKET_GITHUB_CREDENTIAL_INVALID',
  )
  await expectReject(
    'empty credential id',
    async () => github.resolveBotGitHubToken(dataRoot, 'default', '  '),
    'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
  )
  const openai = vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'OpenAI key',
    allowedDomains: ['api.openai.com'],
    authScheme: 'bearer',
    apiKey: 'sk-not-github',
  })
  await expectReject(
    'non-GitHub api_key rejected',
    async () => github.resolveBotGitHubToken(dataRoot, 'default', openai.id),
    'E_MARKET_GITHUB_CREDENTIAL_INVALID',
  )
  const headerScheme = vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'GitHub header scheme',
    allowedDomains: ['api.github.com'],
    authScheme: 'header',
    headerName: 'X-Custom',
    apiKey: TOKEN_A,
  })
  await expectReject(
    'non-bearer GitHub credential rejected',
    async () => github.resolveBotGitHubToken(dataRoot, 'default', headerScheme.id),
    'E_MARKET_GITHUB_CREDENTIAL_INVALID',
  )

  // ── 4. Viewer lookup + verification ─────────────────────────────────────
  const seen = []
  const okFetch = async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers ?? {}, method: init.method ?? 'GET' })
    return res(200, { login: 'octocat', name: 'Octo Cat', avatar_url: 'https://avatars.test/o.png' }, {
      'x-oauth-scopes': ' repo , read:user,, repo ',
    })
  }
  const viewer = await github.fetchGitHubViewer(TOKEN_A, {
    fetch: okFetch,
    apiBaseUrl: 'https://api.github.test/',
  })
  check(
    'viewer resolves login/name/avatar from GET /user',
    viewer.login === 'octocat' && viewer.name === 'Octo Cat' && viewer.avatarUrl === 'https://avatars.test/o.png',
    viewer,
  )
  check(
    'viewer parses x-oauth-scopes into trimmed unique scopes',
    JSON.stringify(viewer.scopes) === JSON.stringify(['repo', 'read:user']),
    viewer.scopes,
  )
  check(
    'viewer request pins bearer/accept/api-version/UA and trailing-slash base',
    seen.length === 1 &&
      seen[0].url === 'https://api.github.test/user' &&
      seen[0].method === 'GET' &&
      seen[0].headers.Authorization === `Bearer ${TOKEN_A}` &&
      seen[0].headers.Accept === 'application/vnd.github+json' &&
      seen[0].headers['X-GitHub-Api-Version'] === '2022-11-28' &&
      seen[0].headers['User-Agent'] === 'fatiao-agent',
    seen[0],
  )

  const verified = await github.verifyBotGitHubCredential(dataRoot, 'default', defaultNewer.id, {
    fetch: okFetch,
    apiBaseUrl: 'https://api.github.test',
  })
  check(
    'verify returns valid viewer details for a live credential',
    verified.valid === true &&
      verified.login === 'octocat' &&
      verified.name === 'Octo Cat' &&
      verified.avatarUrl === 'https://avatars.test/o.png' &&
      JSON.stringify(verified.scopes) === JSON.stringify(['repo', 'read:user']) &&
      !JSON.stringify(verified).includes(TOKEN_B),
    verified,
  )

  const unauthorized = await github.verifyBotGitHubCredential(dataRoot, 'default', defaultNewer.id, {
    fetch: async () => res(401, { message: 'Bad credentials' }),
    apiBaseUrl: 'https://api.github.test',
  })
  check(
    'verify returns valid:false on 401 without echoing the token',
    unauthorized.valid === false &&
      typeof unauthorized.message === 'string' &&
      unauthorized.message.length > 0 &&
      !unauthorized.message.includes(TOKEN_B),
    unauthorized,
  )
  const forbidden = await github.verifyBotGitHubCredential(dataRoot, 'default', defaultNewer.id, {
    fetch: async () => res(403, { message: 'Forbidden' }),
    apiBaseUrl: 'https://api.github.test',
  })
  check(
    'verify returns valid:false on 403 with a redacted message',
    forbidden.valid === false && !String(forbidden.message).includes(TOKEN_B),
    forbidden,
  )
  const noLogin = await github.verifyBotGitHubCredential(dataRoot, 'default', defaultNewer.id, {
    fetch: async () => res(200, { id: 1 }),
    apiBaseUrl: 'https://api.github.test',
  })
  check('verify fails closed when /user has no login', noLogin.valid === false, noLogin)

  const networkErr = await github.verifyBotGitHubCredential(dataRoot, 'default', defaultNewer.id, {
    fetch: async () => {
      throw new Error(`socket hang up while sending Bearer ${TOKEN_B}`)
    },
    apiBaseUrl: 'https://api.github.test',
  })
  check(
    'verify returns valid:false on network error and redacts the echoed token',
    networkErr.valid === false &&
      String(networkErr.message).includes('[REDACTED]') &&
      !String(networkErr.message).includes(TOKEN_B),
    networkErr,
  )

  const missing = await github.verifyBotGitHubCredential(dataRoot, 'bot-b', defaultNewer.id, {
    fetch: okFetch,
    apiBaseUrl: 'https://api.github.test',
  })
  check(
    'verify of a cross-bot credential id returns valid:false (fail-closed)',
    missing.valid === false && !JSON.stringify(missing).includes(TOKEN_B),
    missing,
  )

  const apiKeyOnly = await github.verifyBotGitHubCredential(dataRoot, 'default', openai.id, {
    fetch: okFetch,
    apiBaseUrl: 'https://api.github.test',
  })
  check('verify of a non-GitHub credential returns valid:false', apiKeyOnly.valid === false, apiKeyOnly)
} finally {
  secretBox.setSecretBackendForTest(null)
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

console.log(`\nPASSED (${checks} assertions)`)
