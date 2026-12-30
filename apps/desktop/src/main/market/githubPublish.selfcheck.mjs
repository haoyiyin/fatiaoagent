#!/usr/bin/env node
/**
 * githubPublish selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/githubPublish.selfcheck.mjs
 *
 * Drives the pure-Node GitHub REST/Git Data API publisher through the vault:
 * the token comes from a per-bot encrypted credential (never a global auth
 * file), `/user` resolves the owner, and re-staging + sanitizer + hash checks
 * happen BEFORE the first outbound request. Covers new repo creation + retry,
 * existing repo update, binary blob base64, topic merge, published-record
 * persistence, hash mismatch, sanitizer block, private/foreign repos, cross-bot
 * credential rejection and token redaction on network errors. Fully offline.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const roots = []
function makeRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-github-publish-${label}-`))
  roots.push(dir)
  return dir
}
function writeFile(root, rel, content) {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}
function skillMd(name, description = 'Test skill for publishing.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
}
function makeSkill(root, slug, extra = {}) {
  writeFile(root, `agent/skills/${slug}/SKILL.md`, skillMd(slug))
  for (const [rel, content] of Object.entries(extra)) writeFile(root, `agent/skills/${slug}/${rel}`, content)
}
function makePlugin(root, slug, extra = {}) {
  writeFile(
    root,
    `agent/plugins/${slug}/plugin.json`,
    JSON.stringify(
      { id: slug, name: 'Publish Plugin', description: 'Plugin desc', version: '1.0.0', api: 2, bricks: ['tools'] },
      null,
      2,
    ),
  )
  writeFile(root, `agent/plugins/${slug}/tools.json`, '[]\n')
  for (const [rel, content] of Object.entries(extra)) writeFile(root, `agent/plugins/${slug}/${rel}`, content)
}

let checks = 0
function check(label, cond, detail) {
  if (!cond) {
    assert.ok(cond, `${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  }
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
const credentials = await import('../bots/credentials/store.ts')
const botsStore = await import('../bots/store.ts')
const { publishToGitHub, validatePublishRepoName } = await import('./githubPublish.ts')
const { stageAndScanForPublish, readMarketPublishedMap } = await import('./publishSanitizer.ts')

const TOKEN = 'gho_super_secret_token_value_123456'
const TOKEN_B = 'gho_bot_b_secret_token_value_654321'

try {
  secretBox.setSecretBackendForTest({
    available: () => true,
    encrypt: (plain) => Buffer.from(`SEALED:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (sealed) => {
      const text = sealed.toString('utf8')
      if (!text.startsWith('SEALED:')) throw new Error('not supported')
      return Buffer.from(text.slice('SEALED:'.length), 'base64').toString('utf8')
    },
  })

  function seedCredential(root, botId = 'default', token = TOKEN, label = 'GitHub Token') {
    if (botId !== 'default' && !botsStore.getBot(root, botId)) {
      botsStore.createBot(root, { id: botId, name: `Bot ${botId}` })
    }
    const meta = credentials.createBotCredential(root, botId, {
      kind: 'api_key',
      label,
      allowedDomains: ['api.github.com', 'github.com'],
      authScheme: 'bearer',
      apiKey: token,
    })
    return meta.id
  }

  // ──────────────────────────────────────────────────────────────────────
  // 1. Existing repo update, binary blob base64, topic merge, record write
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('update')
    const credentialId = seedCredential(root)
    const icon = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xfe, 0xff])
    makePlugin(root, 'publish-plugin', { 'assets/icon.png': icon })

    const previewStaged = stageAndScanForPublish(root, {
      kind: 'plugin',
      slug: 'publish-plugin',
      generateReadme: false,
    })
    const confirmHash = previewStaged.preview.packageHash
    const previewFileCount = previewStaged.preview.files.length
    previewStaged.cleanup()

    const requests = []
    const blobs = []
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      requests.push({ method, path: u.pathname, body, headers: init.headers ?? {} })
      if (method === 'GET' && u.pathname === '/user') {
        return res(200, { login: 'octocat', name: 'Octo Cat' }, { 'x-oauth-scopes': 'repo, read:user' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/market-plugin') {
        return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/market-plugin/git/ref/heads/main') {
        return res(200, { object: { sha: '1'.repeat(40) } })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/market-plugin/git/blobs') {
        blobs.push(body)
        return res(201, { sha: `blob-${blobs.length}` })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/market-plugin/git/trees') {
        return res(201, { sha: 'tree-sha-1' })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/market-plugin/git/commits') {
        return res(201, { sha: '2'.repeat(40) })
      }
      if (method === 'PATCH' && u.pathname === '/repos/octocat/market-plugin/git/refs/heads/main') {
        return res(200, { object: { sha: body.sha } })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/market-plugin/topics') {
        return res(200, { names: ['existing-topic', 'fatiao-skill', 'user-topic'] })
      }
      if (method === 'PUT' && u.pathname === '/repos/octocat/market-plugin/topics') {
        return res(200, { names: body.names })
      }
      return res(404, { message: 'not found' })
    }

    const result = await publishToGitHub(
      root,
      {
        botId: 'default',
        credentialId,
        kind: 'plugin',
        slug: 'publish-plugin',
        repoName: 'market-plugin',
        commitMessage: 'Custom publish commit',
        generateReadme: false,
        confirmHash,
        confirmed: true,
      },
      { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', now: () => 1700000000000 },
    )
    check('existing repo update returns expected result', result.repo === 'octocat/market-plugin' && result.repoUrl === 'https://github.com/octocat/market-plugin' && result.branch === 'main' && result.commitSha === '2'.repeat(40) && result.createdRepo === false && result.topic === 'fatiao-plugin' && result.fileCount === previewFileCount)
    check('owner resolved from GET /user before any repo call', requests[0]?.method === 'GET' && requests[0]?.path === '/user' && requests[0]?.headers.Authorization === `Bearer ${TOKEN}`)
    check('result carries merged topics', JSON.stringify(result.topics) === JSON.stringify(['existing-topic', 'user-topic', 'fatiao-plugin']), result.topics)
    const repoGet = requests.find((r) => r.method === 'GET' && r.path === '/repos/octocat/market-plugin')
    check('GitHub requests use vault Bearer token and fatiao-agent UA', Boolean(repoGet) && repoGet.headers.Authorization === `Bearer ${TOKEN}` && repoGet.headers['User-Agent'] === 'fatiao-agent' && repoGet.headers['X-GitHub-Api-Version'] === '2022-11-28')
    check('binary asset uploaded base64 intact', blobs.length === previewFileCount && blobs.some((b) => b.encoding === 'base64' && Buffer.from(b.content, 'base64').equals(icon)), { blobCount: blobs.length })
    const treeReq = requests.find((r) => r.method === 'POST' && r.path.endsWith('/git/trees'))
    check('tree request is a full tree without base_tree', Boolean(treeReq) && Array.isArray(treeReq.body.tree) && treeReq.body.tree.length === previewFileCount && !('base_tree' in treeReq.body) && treeReq.body.tree.every((e) => e.mode === '100644' && e.type === 'blob'))
    const putTopics = requests.find((r) => r.method === 'PUT' && r.path.endsWith('/topics'))
    check('topics PUT removes other kind topics and appends preview topic', JSON.stringify(putTopics?.body?.names) === JSON.stringify(['existing-topic', 'user-topic', 'fatiao-plugin']))
    const commitReq = requests.find((r) => r.method === 'POST' && r.path.endsWith('/git/commits'))
    check('commit has parent head, tree and custom message', JSON.stringify(commitReq.body) === JSON.stringify({ message: 'Custom publish commit', tree: 'tree-sha-1', parents: ['1'.repeat(40)] }))
    const refPatch = requests.find((r) => r.method === 'PATCH' && r.path.endsWith('/git/refs/heads/main'))
    check('ref update fast-forwards with force:false', refPatch.body.sha === '2'.repeat(40) && refPatch.body.force === false)
    const published = readMarketPublishedMap(root)
    const rec = published['plugin:publish-plugin']
    check('published record persisted keyed by kind:slug', rec?.repo === 'octocat/market-plugin' && rec.url === 'https://github.com/octocat/market-plugin' && rec.commitSha === '2'.repeat(40) && rec.topic === 'fatiao-plugin' && rec.publishedAt === new Date(1700000000000).toISOString(), rec)
    check('result contains no access token', !JSON.stringify(result).includes(TOKEN))
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2. New repo creation + ref propagation retry
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('create')
    const credentialId = seedCredential(root)
    makeSkill(root, 'create-skill')
    const hashStaged = stageAndScanForPublish(root, { kind: 'skill', slug: 'create-skill', generateReadme: false })
    const confirmHash = hashStaged.preview.packageHash
    hashStaged.cleanup()

    const requests = []
    let refCalls = 0
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      requests.push({ method, path: u.pathname, body })
      if (method === 'GET' && u.pathname === '/user') return res(200, { login: 'octocat' })
      if (method === 'GET' && u.pathname === '/repos/octocat/brand-new') return res(404, { message: 'not found' })
      if (method === 'POST' && u.pathname === '/user/repos') {
        return res(201, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/brand-new/git/ref/heads/main') {
        refCalls++
        if (refCalls === 1) return res(404, { message: 'empty repo' })
        return res(200, { object: { sha: '3'.repeat(40) } })
      }
      if (method === 'POST' && u.pathname.endsWith('/git/blobs')) return res(201, { sha: `blob-${requests.length}` })
      if (method === 'POST' && u.pathname.endsWith('/git/trees')) return res(201, { sha: 'tree-new' })
      if (method === 'POST' && u.pathname.endsWith('/git/commits')) return res(201, { sha: '4'.repeat(40) })
      if (method === 'PATCH' && u.pathname.endsWith('/git/refs/heads/main')) return res(200, {})
      if (method === 'GET' && u.pathname.endsWith('/topics')) return res(200, { names: [] })
      if (method === 'PUT' && u.pathname.endsWith('/topics')) return res(200, { names: body.names })
      return res(404, { message: 'not found' })
    }
    const result = await publishToGitHub(
      root,
      { botId: 'default', credentialId, kind: 'skill', slug: 'create-skill', repoName: 'brand-new', description: 'New repo description', generateReadme: false, confirmHash, confirmed: true },
      { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', retryDelayMs: 0, sleep: async () => {} },
    )
    const createReq = requests.find((r) => r.method === 'POST' && r.path === '/user/repos')
    check('new repo created public with auto_init', Boolean(createReq) && createReq.body.name === 'brand-new' && createReq.body.private === false && createReq.body.auto_init === true && createReq.body.description === 'New repo description')
    check('new repo result sets createdRepo true', result.createdRepo === true && result.repo === 'octocat/brand-new')
    check('ref 404 propagation retried then succeeded', refCalls === 2, refCalls)
    check('default topic attached on new repo', JSON.stringify(result.topics) === JSON.stringify(['fatiao-skill']), result.topics)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2b. Confirmed empty existing repo fails before any write with guidance
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('existing-empty')
    const credentialId = seedCredential(root)
    makeSkill(root, 'empty-skill')
    const staged = stageAndScanForPublish(root, {
      kind: 'skill',
      slug: 'empty-skill',
      generateReadme: false,
    })
    const confirmHash = staged.preview.packageHash
    staged.cleanup()

    const requests = []
    const writes = []
    let refLookups = 0
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      requests.push({ method, path: u.pathname })
      if (method === 'GET' && u.pathname === '/user') return res(200, { login: 'octocat' })
      if (method === 'GET' && u.pathname === '/repos/octocat/existing-empty') {
        return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/existing-empty/git/ref/heads/main') {
        refLookups++
        return res(409, { message: 'Git Repository is empty.' })
      }
      if (method !== 'GET') {
        writes.push({ method, path: u.pathname })
        return res(409, { message: 'write must not be attempted for an empty repository' })
      }
      return res(404, { message: 'not found' })
    }

    const err = await expectReject(
      'confirmed empty repository fails before any write',
      () =>
        publishToGitHub(
          root,
          {
            botId: 'default',
            credentialId,
            kind: 'skill',
            slug: 'empty-skill',
            repoName: 'existing-empty',
            generateReadme: false,
            confirmHash,
            confirmed: true,
          },
          { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', retryDelayMs: 0, sleep: async () => {} },
        ),
      'E_MARKET_GITHUB_REF_FAILED',
    )
    check('confirmed empty repo is read once (documented 409 is terminal)', refLookups === 1, refLookups)
    check(
      'confirmed empty repo sends zero writes (no POST git/refs, blobs, trees, commits or topics)',
      writes.length === 0 && requests.every((r) => r.method === 'GET'),
      { writes, methods: requests.map((r) => r.method) },
    )
    check(
      'confirmed empty repo error gives initialize-repo-first guidance',
      /empty/i.test(err?.message ?? '') &&
        /initiali[sz]e/i.test(err?.message ?? '') &&
        /README|first commit/i.test(err?.message ?? ''),
      err?.message,
    )
    check(
      'confirmed empty repo persists no published record',
      !readMarketPublishedMap(root)['skill:empty-skill'],
      readMarketPublishedMap(root),
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2c. Retry after a post-ref failure builds on the new branch head
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('retry-existing')
    const credentialId = seedCredential(root)
    makeSkill(root, 'retry-skill')
    const staged = stageAndScanForPublish(root, {
      kind: 'skill',
      slug: 'retry-skill',
      generateReadme: false,
    })
    const confirmHash = staged.preview.packageHash
    const previewPaths = staged.preview.files.map((f) => f.path)
    staged.cleanup()

    let headSha = '1'.repeat(40)
    let commits = 0
    let topicsPuts = 0
    const commitsBodies = []
    const refPatches = []
    const trees = []
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      if (method === 'GET' && u.pathname === '/user') return res(200, { login: 'octocat' })
      if (method === 'GET' && u.pathname === '/repos/octocat/retry-repo') {
        return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/retry-repo/git/ref/heads/main') {
        return res(200, { object: { sha: headSha } })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/retry-repo/git/blobs') {
        return res(201, { sha: 'blob-retry' })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/retry-repo/git/trees') {
        trees.push(body)
        return res(201, { sha: `tree-retry-${trees.length}` })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/retry-repo/git/commits') {
        commits++
        commitsBodies.push(body)
        return res(201, { sha: `${commits}`.repeat(40).slice(0, 40) })
      }
      if (method === 'PATCH' && u.pathname === '/repos/octocat/retry-repo/git/refs/heads/main') {
        refPatches.push(body)
        headSha = body.sha
        return res(200, { object: { sha: body.sha } })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/retry-repo/topics') {
        return res(200, { names: ['keep-topic'] })
      }
      if (method === 'PUT' && u.pathname === '/repos/octocat/retry-repo/topics') {
        topicsPuts++
        if (topicsPuts === 1) return res(500, { message: 'temporary topics failure' })
        return res(200, { names: body.names })
      }
      return res(404, { message: 'not found' })
    }
    const args = {
      botId: 'default',
      credentialId,
      kind: 'skill',
      slug: 'retry-skill',
      repoName: 'retry-repo',
      generateReadme: false,
      confirmHash,
      confirmed: true,
    }
    await expectReject(
      'first publish fails at topics after advancing the branch',
      () =>
        publishToGitHub(root, args, {
          fetch: mockFetch,
          apiBaseUrl: 'https://api.github.test',
          retryDelayMs: 0,
          sleep: async () => {},
        }),
      'E_MARKET_GITHUB_TOPICS_FAILED',
    )
    check(
      'failed publish leaves the branch at the first commit and writes no published record',
      headSha === '1'.repeat(40) &&
        !readMarketPublishedMap(root)['skill:retry-skill'] &&
        commits === 1,
      { headSha, commits },
    )
    const retry = await publishToGitHub(root, args, {
      fetch: mockFetch,
      apiBaseUrl: 'https://api.github.test',
      retryDelayMs: 0,
      sleep: async () => {},
    })
    check(
      'retry reads the advanced branch head and creates a second commit on top of it',
      commits === 2 &&
        commitsBodies[1].parents.length === 1 &&
        commitsBodies[1].parents[0] === '1'.repeat(40) &&
        commitsBodies[1].tree === 'tree-retry-2' &&
        retry.branch === 'main' &&
        retry.createdRepo === false,
      { commits, secondCommit: commitsBodies[1], retry },
    )
    check(
      'both attempts fast-forward without force and keep identical file manifests',
      refPatches.length === 2 &&
        refPatches.every((p) => p.force === false) &&
        trees.length === 2 &&
        JSON.stringify(trees[0].tree.map((e) => e.path)) === JSON.stringify(previewPaths) &&
        JSON.stringify(trees[1].tree.map((e) => e.path)) === JSON.stringify(previewPaths),
      { refPatches, tree0: trees[0]?.tree?.map((e) => e.path), previewPaths },
    )
    check(
      'retry persists the second commit as the published record',
      readMarketPublishedMap(root)['skill:retry-skill']?.commitSha === retry.commitSha &&
        retry.commitSha === '2'.repeat(40),
      readMarketPublishedMap(root)['skill:retry-skill'],
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2d. Generic/transient 409 is retried and can still publish normally
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('transient-409')
    const credentialId = seedCredential(root)
    makeSkill(root, 'transient-skill')
    const staged = stageAndScanForPublish(root, {
      kind: 'skill',
      slug: 'transient-skill',
      generateReadme: false,
    })
    const confirmHash = staged.preview.packageHash
    staged.cleanup()

    const requests = []
    let refLookups = 0
    let refPatches = 0
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      requests.push({ method, path: u.pathname, body })
      if (method === 'GET' && u.pathname === '/user') return res(200, { login: 'octocat' })
      if (method === 'GET' && u.pathname === '/repos/octocat/transient-repo') {
        return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/transient-repo/git/ref/heads/main') {
        refLookups++
        if (refLookups < 3) return res(409, { message: 'Conflict' })
        return res(200, { object: { sha: '1'.repeat(40) } })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/transient-repo/git/blobs') {
        return res(201, { sha: 'blob-transient' })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/transient-repo/git/trees') {
        return res(201, { sha: 'tree-transient' })
      }
      if (method === 'POST' && u.pathname === '/repos/octocat/transient-repo/git/commits') {
        return res(201, { sha: '2'.repeat(40) })
      }
      if (method === 'PATCH' && u.pathname === '/repos/octocat/transient-repo/git/refs/heads/main') {
        refPatches++
        return res(200, { object: { sha: body.sha } })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/transient-repo/topics') {
        return res(200, { names: [] })
      }
      if (method === 'PUT' && u.pathname === '/repos/octocat/transient-repo/topics') {
        return res(200, { names: body.names })
      }
      return res(404, { message: 'not found' })
    }

    const result = await publishToGitHub(
      root,
      {
        botId: 'default',
        credentialId,
        kind: 'skill',
        slug: 'transient-skill',
        repoName: 'transient-repo',
        generateReadme: false,
        confirmHash,
        confirmed: true,
      },
      { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', retryDelayMs: 0, sleep: async () => {} },
    )
    check('generic 409 is retried until the branch head is readable', refLookups === 3, refLookups)
    check(
      'generic 409 publish succeeds via PATCH refs and never POSTs git/refs',
      result.commitSha === '2'.repeat(40) &&
        result.branch === 'main' &&
        refPatches === 1 &&
        requests.every((r) => !(r.method === 'POST' && r.path.endsWith('/git/refs'))),
      { refPatches, requests: requests.filter((r) => r.method !== 'GET') },
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2e. Persistent generic 409 fails after retries without empty guidance
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('generic-409')
    const credentialId = seedCredential(root)
    makeSkill(root, 'generic-skill')
    const staged = stageAndScanForPublish(root, {
      kind: 'skill',
      slug: 'generic-skill',
      generateReadme: false,
    })
    const confirmHash = staged.preview.packageHash
    staged.cleanup()

    const writes = []
    let refLookups = 0
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const method = init.method ?? 'GET'
      if (method === 'GET' && u.pathname === '/user') return res(200, { login: 'octocat' })
      if (method === 'GET' && u.pathname === '/repos/octocat/generic-repo') {
        return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
      }
      if (method === 'GET' && u.pathname === '/repos/octocat/generic-repo/git/ref/heads/main') {
        refLookups++
        return res(409, { message: 'Conflict' })
      }
      if (method !== 'GET') {
        writes.push({ method, path: u.pathname })
        return res(500, { message: 'write must not be attempted' })
      }
      return res(404, { message: 'not found' })
    }

    const err = await expectReject(
      'persistent generic 409 rejects as ref failure',
      () =>
        publishToGitHub(
          root,
          {
            botId: 'default',
            credentialId,
            kind: 'skill',
            slug: 'generic-skill',
            repoName: 'generic-repo',
            generateReadme: false,
            confirmHash,
            confirmed: true,
          },
          { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', retryDelayMs: 0, sleep: async () => {} },
        ),
      'E_MARKET_GITHUB_REF_FAILED',
    )
    check('generic 409 is retried three times before failing', refLookups === 3, refLookups)
    check('generic 409 failure makes no writes', writes.length === 0, writes)
    check(
      'generic 409 failure does not claim the repository is empty or needs initialization',
      !/empty|initiali[sz]e/i.test(err?.message ?? ''),
      err?.message,
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 3. Fail-closed paths before any write
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('fail')
    const credentialId = seedCredential(root)
    makeSkill(root, 'fail-skill')
    const staged = stageAndScanForPublish(root, { kind: 'skill', slug: 'fail-skill', generateReadme: false })
    const goodHash = staged.preview.packageHash
    staged.cleanup()

    let fetchCalls = 0
    const throwingFetch = async () => {
      fetchCalls++
      return res(500, {})
    }

    await expectReject(
      'hash mismatch before network',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: 'repo-one', generateReadme: false, confirmHash: '0'.repeat(64), confirmed: true },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_PUBLISH_HASH_MISMATCH',
    )
    check('hash mismatch never contacts GitHub', fetchCalls === 0)

    makeSkill(root, 'blocked-skill', {
      'leak.txt': `token=sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'}`,
    })
    const blockedStage = stageAndScanForPublish(root, { kind: 'skill', slug: 'blocked-skill', generateReadme: false })
    const blockedHash = blockedStage.preview.packageHash
    blockedStage.cleanup()
    await expectReject(
      'sanitizer failure blocks publish',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'blocked-skill', repoName: 'repo-two', generateReadme: false, confirmHash: blockedHash, confirmed: true },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_PUBLISH_BLOCKED',
    )
    check('blocked package never contacts GitHub', fetchCalls === 0)

    await expectReject(
      'confirmed:false rejected',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: 'repo-three', generateReadme: false, confirmHash: goodHash, confirmed: false },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_PUBLISH_CONFIRM_REQUIRED',
    )
    await expectReject(
      'malformed confirmHash rejected',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: 'repo-three', generateReadme: false, confirmHash: 'not-a-hash', confirmed: true },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_PUBLISH_INVALID_HASH',
    )
    for (const bad of ['.', '..', '../evil', 'a/b', 'has space', 'contains..dots']) {
      await expectReject(
        `invalid repoName ${JSON.stringify(bad)}`,
        () =>
          publishToGitHub(
            root,
            { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: bad, generateReadme: false, confirmHash: goodHash, confirmed: true },
            { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
          ),
        'E_MARKET_PUBLISH_INVALID_REPO',
      )
    }
    check('validatePublishRepoName accepts normal names', validatePublishRepoName('my-repo_1.2') === 'my-repo_1.2')

    await expectReject(
      'private existing repo refused',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: 'private-repo', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async (url) => {
              const path = new URL(String(url)).pathname
              if (path === '/user') return res(200, { login: 'octocat' })
              return res(200, { owner: { login: 'octocat' }, private: true, default_branch: 'main' })
            },
          },
        ),
      'E_MARKET_GITHUB_REPO_PRIVATE',
    )
    await expectReject(
      'foreign existing repo refused',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'fail-skill', repoName: 'foreign-repo', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async (url) => {
              const path = new URL(String(url)).pathname
              if (path === '/user') return res(200, { login: 'octocat' })
              return res(200, { owner: { login: 'someone-else' }, private: false, default_branch: 'main' })
            },
          },
        ),
      'E_MARKET_GITHUB_REPO_OWNER_MISMATCH',
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 4. Missing / cross-bot credentials fail closed before any upload
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('no-credential')
    makeSkill(root, 'fail-skill')
    const staged = stageAndScanForPublish(root, { kind: 'skill', slug: 'fail-skill', generateReadme: false })
    const goodHash = staged.preview.packageHash
    staged.cleanup()
    let fetchCalls = 0
    await expectReject(
      'no credential in the active bot rejected',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId: 'does-not-exist', kind: 'skill', slug: 'fail-skill', repoName: 'repo-four', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async () => {
              fetchCalls++
              return res(500, {})
            },
          },
        ),
      'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
    )
    check('missing credential never contacts GitHub', fetchCalls === 0)
  }
  {
    const root = makeRoot('cross-bot')
    const defaultCredentialId = seedCredential(root, 'default')
    seedCredential(root, 'bot-b', TOKEN_B)
    makeSkill(root, 'fail-skill')
    const staged = stageAndScanForPublish(root, { kind: 'skill', slug: 'fail-skill', generateReadme: false })
    const goodHash = staged.preview.packageHash
    staged.cleanup()
    let fetchCalls = 0
    await expectReject(
      'credential id from another bot rejected',
      () =>
        publishToGitHub(
          root,
          { botId: 'bot-b', credentialId: defaultCredentialId, kind: 'skill', slug: 'fail-skill', repoName: 'repo-five', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async () => {
              fetchCalls++
              return res(500, {})
            },
          },
        ),
      'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
    )
    check('cross-bot credential never contacts GitHub', fetchCalls === 0)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 5. A network error that echoes the token is redacted
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('redact')
    const credentialId = seedCredential(root)
    makeSkill(root, 'redact-skill')
    const staged = stageAndScanForPublish(root, { kind: 'skill', slug: 'redact-skill', generateReadme: false })
    const goodHash = staged.preview.packageHash
    staged.cleanup()
    const err = await expectReject(
      'network failure while resolving the viewer',
      () =>
        publishToGitHub(
          root,
          { botId: 'default', credentialId, kind: 'skill', slug: 'redact-skill', repoName: 'repo-six', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async () => {
              throw new Error(`connect ECONNRESET with Authorization: Bearer ${TOKEN}`)
            },
          },
        ),
      'E_MARKET_GITHUB_AUTH_FAILED',
    )
    check(
      'network error message redacts the bearer token',
      Boolean(err) && !String(err.message).includes(TOKEN) && String(err.message).includes('[REDACTED]'),
      err?.message,
    )
  }
} finally {
  secretBox.setSecretBackendForTest(null)
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
}

console.log(`\nPASSED (${checks} assertions)`)
