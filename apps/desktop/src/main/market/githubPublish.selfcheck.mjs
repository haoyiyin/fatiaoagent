#!/usr/bin/env node
/**
 * githubPublish selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/githubPublish.selfcheck.mjs
 *
 * Drives the pure-Node GitHub REST/Git Data API publisher against a mock
 * `fetch`: new repo creation + retry, existing repo update, binary blob base64,
 * topic merge, published-record persistence, hash mismatch, sanitizer block,
 * and refusing private/foreign repos. Fully offline.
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
function res(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  }
}

const secretBox = await import('../agent/credentials/secretBox.ts')
const auth = await import('./githubAuth.ts')
const { publishToGitHub, validatePublishRepoName } = await import('./githubPublish.ts')
const { stageAndScanForPublish, readMarketPublishedMap } = await import('./publishSanitizer.ts')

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

  function seedAuth(root, login = 'octocat', token = 'gho_super_secret_token_value_123456') {
    const blob = secretBox.encryptString(token).blob
    const file = auth.githubAuthFilePath(root)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tokenBlob: blob,
        login,
        name: 'Octo Cat',
        scope: 'public_repo',
        clientId: 'clientid12345',
        updatedAt: new Date(0).toISOString(),
      }),
      'utf-8',
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 1. Existing repo update, binary blob base64, topic merge, record write
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('update')
    seedAuth(root)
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
    check('result carries merged topics', JSON.stringify(result.topics) === JSON.stringify(['existing-topic', 'user-topic', 'fatiao-plugin']), result.topics)
    const repoGet = requests.find((r) => r.method === 'GET' && r.path === '/repos/octocat/market-plugin')
    check('GitHub requests use Bearer token and fatiao-agent UA', Boolean(repoGet) && repoGet.headers.Authorization === 'Bearer gho_super_secret_token_value_123456' && repoGet.headers['User-Agent'] === 'fatiao-agent')
    check('binary asset uploaded base64 intact', blobs.length === previewFileCount && blobs.some((b) => b.encoding === 'base64' && Buffer.from(b.content, 'base64').equals(icon)), { blobCount: blobs.length, icon: blobs.map((b) => b.content) })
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
    check('result contains no access token', !JSON.stringify(result).includes('gho_super_secret_token_value_123456'))
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2. New repo creation + ref propagation retry
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('create')
    seedAuth(root)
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
      { kind: 'skill', slug: 'create-skill', repoName: 'brand-new', description: 'New repo description', generateReadme: false, confirmHash, confirmed: true },
      { fetch: mockFetch, apiBaseUrl: 'https://api.github.test', retryDelayMs: 0, sleep: async () => {} },
    )
    const createReq = requests.find((r) => r.method === 'POST' && r.path === '/user/repos')
    check('new repo created public with auto_init', Boolean(createReq) && createReq.body.name === 'brand-new' && createReq.body.private === false && createReq.body.auto_init === true && createReq.body.description === 'New repo description')
    check('new repo result sets createdRepo true', result.createdRepo === true && result.repo === 'octocat/brand-new')
    check('ref 404 propagation retried then succeeded', refCalls === 2, refCalls)
    check('default topic attached on new repo', JSON.stringify(result.topics) === JSON.stringify(['fatiao-skill']), result.topics)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 3. Fail-closed paths before any write
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('fail')
    seedAuth(root)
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
          { kind: 'skill', slug: 'fail-skill', repoName: 'repo-one', generateReadme: false, confirmHash: '0'.repeat(64), confirmed: true },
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
          { kind: 'skill', slug: 'blocked-skill', repoName: 'repo-two', generateReadme: false, confirmHash: blockedHash, confirmed: true },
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
          { kind: 'skill', slug: 'fail-skill', repoName: 'repo-three', generateReadme: false, confirmHash: goodHash, confirmed: false },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_PUBLISH_CONFIRM_REQUIRED',
    )
    await expectReject(
      'malformed confirmHash rejected',
      () =>
        publishToGitHub(
          root,
          { kind: 'skill', slug: 'fail-skill', repoName: 'repo-three', generateReadme: false, confirmHash: 'not-a-hash', confirmed: true },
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
            { kind: 'skill', slug: 'fail-skill', repoName: bad, generateReadme: false, confirmHash: goodHash, confirmed: true },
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
          { kind: 'skill', slug: 'fail-skill', repoName: 'private-repo', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async () => res(200, { owner: { login: 'octocat' }, private: true, default_branch: 'main' }),
          },
        ),
      'E_MARKET_GITHUB_REPO_PRIVATE',
    )
    await expectReject(
      'foreign existing repo refused',
      () =>
        publishToGitHub(
          root,
          { kind: 'skill', slug: 'fail-skill', repoName: 'foreign-repo', generateReadme: false, confirmHash: goodHash, confirmed: true },
          {
            apiBaseUrl: 'https://api.github.test',
            fetch: async () => res(200, { owner: { login: 'someone-else' }, private: false, default_branch: 'main' }),
          },
        ),
      'E_MARKET_GITHUB_REPO_OWNER_MISMATCH',
    )

    const loggedOut = makeRoot('logged-out')
    makeSkill(loggedOut, 'fail-skill')
    await expectReject(
      'not connected rejected before staging/network',
      () =>
        publishToGitHub(
          loggedOut,
          { kind: 'skill', slug: 'fail-skill', repoName: 'repo-four', generateReadme: false, confirmHash: goodHash, confirmed: true },
          { fetch: throwingFetch, apiBaseUrl: 'https://api.github.test' },
        ),
      'E_MARKET_GITHUB_NOT_CONNECTED',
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
