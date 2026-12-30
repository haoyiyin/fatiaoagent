/**
 * Pure-Node GitHub REST + Git Data API publisher for Community Market Route A.
 *
 * No `git` / `gh` CLI is ever spawned. Every request is testable offline through
 * an injected `fetch` and `apiBaseUrl`. The sanitizer runs fresh on every publish
 * and the confirm hash must still match before a single byte reaches GitHub.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MarketError } from './installer'
import { fetchGitHubViewer, resolveBotGitHubToken } from './githubCredentials'
import { redactSecrets } from '../bots/credentials/redact'
import {
  stageAndScanForPublish,
  writeMarketPublishedRecord,
} from './publishSanitizer'
import type {
  MarketPublishArgs,
  MarketPublishResult,
  MarketPublishedRecord,
} from './types'

export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com'
export const MARKET_TOPICS = ['fatiao-skill', 'fatiao-plugin', 'fatiao-bot'] as const

const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/
const HASH_RE = /^[0-9a-f]{64}$/
const FETCH_TIMEOUT_MS = 30_000

export type GitHubPublishOptions = {
  fetch?: typeof fetch
  apiBaseUrl?: string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  retryDelayMs?: number
}

export function validatePublishRepoName(repoName: string): string {
  const value = String(repoName ?? '')
  if (
    !value ||
    !REPO_NAME_RE.test(value) ||
    value === '.' ||
    value === '..' ||
    value.includes('..') ||
    /[\s/\\]/.test(value)
  ) {
    throw new MarketError(
      'E_MARKET_PUBLISH_INVALID_REPO',
      'Invalid GitHub repository name (use letters, digits, dot, dash, underscore only)',
    )
  }
  return value
}

type GhResponse = {
  status: number
  ok: boolean
  data: Record<string, unknown> | null
}

async function parseResponse(res: Response): Promise<Record<string, unknown> | null> {
  try {
    if (typeof res.text === 'function') {
      const text = await res.text()
      if (!text) return null
      const parsed = JSON.parse(text) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    }
    if (typeof res.json === 'function') {
      const parsed = (await res.json()) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    }
  } catch {
    return null
  }
  return null
}

function encodePathPart(value: string): string {
  return encodeURIComponent(value)
}

function encodeBranch(branch: string): string {
  return branch
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/')
}

function errorSummaryFindings(
  findings: Array<{ code: string; file: string; line?: number; detail: string }>,
): string {
  return findings
    .slice(0, 8)
    .map((f) => {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(package)'
      return `${f.code} @ ${loc}: ${f.detail}`
    })
    .join('; ')
}

export async function publishToGitHub(
  dataRoot: string,
  args: MarketPublishArgs,
  opts: GitHubPublishOptions = {},
): Promise<MarketPublishResult> {
  if (args?.confirmed !== true) {
    throw new MarketError(
      'E_MARKET_PUBLISH_CONFIRM_REQUIRED',
      'Publishing requires explicit user confirmation (confirmed: true)',
    )
  }
  const confirmHash = String(args.confirmHash ?? '')
  if (!HASH_RE.test(confirmHash)) {
    throw new MarketError(
      'E_MARKET_PUBLISH_INVALID_HASH',
      'Publish confirmHash must be a 64-character lowercase hex SHA-256 hash',
    )
  }
  const repoName = validatePublishRepoName(args.repoName)

  // The token comes from the bot's own encrypted vault. Resolution is local only:
  // nothing reaches the network until the package has been re-staged, re-scanned
  // and the confirm hash still matches (see the fail-closed block below).
  const resolved = resolveBotGitHubToken(
    dataRoot,
    String(args.botId ?? ''),
    String(args.credentialId ?? ''),
  )
  const token = resolved.token

  try {
    return await publishWithToken(dataRoot, args, repoName, token, opts)
  } catch (err) {
    // A network/HTTP failure can echo request headers; never let the bearer leak.
    if (err instanceof MarketError) {
      throw new MarketError(err.fatiaoCode, redactSecrets(err.message, [token]))
    }
    throw new MarketError(
      'E_MARKET_GITHUB_NETWORK',
      redactSecrets(err instanceof Error ? err.message : String(err), [token]),
    )
  }
}

async function publishWithToken(
  dataRoot: string,
  args: MarketPublishArgs,
  repoName: string,
  token: string,
  opts: GitHubPublishOptions,
): Promise<MarketPublishResult> {
  const confirmHash = String(args.confirmHash ?? '')

  const fetchImpl = opts.fetch ?? fetch
  const apiBase = (opts.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, '')
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)))
  const retryDelayMs =
    typeof opts.retryDelayMs === 'number' && opts.retryDelayMs >= 0 ? opts.retryDelayMs : 500
  const now = opts.now ?? Date.now

  const ghFetch = async (
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<GhResponse> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'fatiao-agent',
      ...(init.headers ?? {}),
    }
    let body: string | undefined
    if (init.body !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json'
      body = JSON.stringify(init.body)
    }
    try {
      const res = await fetchImpl(`${apiBase}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      })
      const data = await parseResponse(res)
      return { status: res.status, ok: res.ok, data }
    } catch (err) {
      throw new MarketError(
        'E_MARKET_GITHUB_NETWORK',
        `GitHub request failed (${init.method ?? 'GET'} ${path}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  const repoPathFor = (ownerLogin: string): string =>
    `/repos/${encodePathPart(ownerLogin)}/${encodePathPart(repoName)}`

  let staged: ReturnType<typeof stageAndScanForPublish> | null = null
  try {
    staged = stageAndScanForPublish(dataRoot, {
      kind: args.kind,
      slug: args.slug,
      repoName,
      description: args.description,
      license: args.license,
      generateReadme: args.generateReadme,
    })
    const { preview, stagingDir } = staged

    if (!preview.passed) {
      const summary = errorSummaryFindings(preview.blockedFindings)
      throw new MarketError(
        'E_MARKET_PUBLISH_BLOCKED',
        `Publish blocked by sanitizer: ${summary || 'blocked findings present'}`,
      )
    }
    if (preview.packageHash !== confirmHash) {
      throw new MarketError(
        'E_MARKET_PUBLISH_HASH_MISMATCH',
        '打包内容在确认后发生变化，请重新预览确认',
      )
    }

    // First network call: resolve the publishing account from the vault token.
    // Nothing above this line touched the network.
    const viewer = await fetchGitHubViewer(token, { fetch: fetchImpl, apiBaseUrl: apiBase })
    const owner = viewer.login
    const repoPath = repoPathFor(owner)

    // 1. Ensure the public repository exists (create on 404, verify ownership/privacy on 200).
    let createdRepo = false
    let defaultBranch = 'main'
    const repoLookup = await ghFetch(repoPath)
    if (repoLookup.status === 404) {
      const createRes = await ghFetch('/user/repos', {
        method: 'POST',
        body: {
          name: repoName,
          description:
            (args.description?.trim() || `Fatiao ${args.kind} package ${args.slug}`).slice(0, 350),
          private: false,
          auto_init: true,
        },
      })
      if (!createRes.ok || !createRes.data) {
        throw new MarketError(
          'E_MARKET_GITHUB_REPO_CREATE_FAILED',
          `Failed to create GitHub repository ${owner}/${repoName}: HTTP ${createRes.status}`,
        )
      }
      createdRepo = true
      if (typeof createRes.data['default_branch'] === 'string' && createRes.data['default_branch']) {
        defaultBranch = createRes.data['default_branch']
      }
    } else if (repoLookup.status === 200 && repoLookup.data) {
      const repoOwner = (repoLookup.data['owner'] as { login?: unknown } | undefined)?.login
      if (typeof repoOwner !== 'string' || repoOwner.toLowerCase() !== owner.toLowerCase()) {
        throw new MarketError(
          'E_MARKET_GITHUB_REPO_OWNER_MISMATCH',
          `Repository ${owner}/${repoName} is owned by another account`,
        )
      }
      if (repoLookup.data['private'] !== false) {
        throw new MarketError(
          'E_MARKET_GITHUB_REPO_PRIVATE',
          `Refusing to publish into non-public repository ${owner}/${repoName}`,
        )
      }
      if (
        typeof repoLookup.data['default_branch'] === 'string' &&
        repoLookup.data['default_branch']
      ) {
        defaultBranch = repoLookup.data['default_branch']
      }
    } else {
      throw new MarketError(
        'E_MARKET_GITHUB_REPO_LOOKUP_FAILED',
        `Failed to inspect GitHub repository ${owner}/${repoName}: HTTP ${repoLookup.status}`,
      )
    }
    const branch = defaultBranch || 'main'

    // 2. Read the current head of the default branch (new repos may need a short wait).
    let headSha = ''
    let lastRefStatus = 0
    let existingEmptyRepo = false
    for (let attempt = 0; attempt <= 2; attempt++) {
      const refRes = await ghFetch(
        `${repoPath}/git/ref/heads/${encodeBranch(branch)}`,
      )
      lastRefStatus = refRes.status
      const sha =
        ((refRes.data?.['object'] as { sha?: unknown } | undefined)?.sha ??
          refRes.data?.['sha']) as unknown
      if (refRes.status === 200 && typeof sha === 'string' && sha) {
        headSha = sha
        break
      }
      // GitHub answers 409 "Git Repository is empty" for an existing public
      // repo with no commits yet. Publishing into it needs a root commit and a
      // new ref instead of treating the missing head as a failed lookup.
      if (refRes.status === 409 && !createdRepo) {
        existingEmptyRepo = true
        break
      }
      if ((refRes.status === 404 || refRes.status === 409) && attempt < 2) {
        await sleep(retryDelayMs)
        continue
      }
      throw new MarketError(
        'E_MARKET_GITHUB_REF_FAILED',
        `Failed to read branch ${branch} of ${owner}/${repoName}: HTTP ${lastRefStatus}`,
      )
    }
    if (!headSha && !existingEmptyRepo) {
      throw new MarketError(
        'E_MARKET_GITHUB_REF_FAILED',
        `Failed to read branch ${branch} of ${owner}/${repoName}: HTTP ${lastRefStatus}`,
      )
    }

    // 3. Create blobs (base64 so binary assets stay intact).
    const treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = []
    for (const file of preview.files) {
      const bytes = readFileSync(join(stagingDir, file.path))
      const blobRes = await ghFetch(`${repoPath}/git/blobs`, {
        method: 'POST',
        body: {
          content: bytes.toString('base64'),
          encoding: 'base64',
        },
      })
      const blobSha = blobRes.data?.['sha']
      if (!blobRes.ok || typeof blobSha !== 'string' || !blobSha) {
        throw new MarketError(
          'E_MARKET_GITHUB_BLOB_FAILED',
          `Failed to create blob for ${file.path}: HTTP ${blobRes.status}`,
        )
      }
      treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha })
    }

    // 4. Create a fresh full tree (no base_tree so deleted local files disappear).
    const treeRes = await ghFetch(`${repoPath}/git/trees`, {
      method: 'POST',
      body: { tree: treeEntries },
    })
    const treeSha = treeRes.data?.['sha']
    if (!treeRes.ok || typeof treeSha !== 'string' || !treeSha) {
      throw new MarketError(
        'E_MARKET_GITHUB_TREE_FAILED',
        `Failed to create git tree: HTTP ${treeRes.status}`,
      )
    }

    // 5. Create commit on top of the current branch head.
    const commitMessage =
      (args.commitMessage?.trim() || `Publish ${args.kind} ${args.slug} via Fatiao Agent`).slice(
        0,
        500,
      )
    const commitRes = await ghFetch(`${repoPath}/git/commits`, {
      method: 'POST',
      body: {
        message: commitMessage,
        tree: treeSha,
        ...(headSha ? { parents: [headSha] } : {}),
      },
    })
    const commitSha = commitRes.data?.['sha']
    if (!commitRes.ok || typeof commitSha !== 'string' || !commitSha) {
      throw new MarketError(
        'E_MARKET_GITHUB_COMMIT_FAILED',
        `Failed to create git commit: HTTP ${commitRes.status}`,
      )
    }

    // 6. Fast-forward the branch ref (never force push), or create the first
    //    ref when the existing public repository was empty.
    if (existingEmptyRepo) {
      const createRefRes = await ghFetch(`${repoPath}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: commitSha },
      })
      if (!createRefRes.ok) {
        throw new MarketError(
          'E_MARKET_GITHUB_REF_UPDATE_FAILED',
          `Failed to create branch ${branch}: HTTP ${createRefRes.status}`,
        )
      }
    } else {
      const updateRes = await ghFetch(
        `${repoPath}/git/refs/heads/${encodeBranch(branch)}`,
        {
          method: 'PATCH',
          body: { sha: commitSha, force: false },
        },
      )
      if (!updateRes.ok) {
        throw new MarketError(
          'E_MARKET_GITHUB_REF_UPDATE_FAILED',
          `Failed to update branch ${branch}: HTTP ${updateRes.status}`,
        )
      }
    }

    // 7. Attach the discovery topic, preserving the user's other topics.
    const topicsGet = await ghFetch(`${repoPath}/topics`)
    if (!topicsGet.ok) {
      throw new MarketError(
        'E_MARKET_GITHUB_TOPICS_FAILED',
        `Failed to read repository topics: HTTP ${topicsGet.status}`,
      )
    }
    const existingNames = Array.isArray(topicsGet.data?.['names'])
      ? (topicsGet.data?.['names'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : []
    const otherTopics: string[] = []
    for (const name of existingNames) {
      if ((MARKET_TOPICS as readonly string[]).includes(name)) continue
      if (name === preview.topic) continue
      if (!otherTopics.includes(name)) otherTopics.push(name)
    }
    const topics = [...otherTopics.slice(0, 19), preview.topic]
    const topicsPut = await ghFetch(`${repoPath}/topics`, {
      method: 'PUT',
      body: { names: topics },
    })
    if (!topicsPut.ok) {
      throw new MarketError(
        'E_MARKET_GITHUB_TOPICS_FAILED',
        `Failed to update repository topics: HTTP ${topicsPut.status}`,
      )
    }
    const finalTopics = Array.isArray(topicsPut.data?.['names'])
      ? (topicsPut.data?.['names'] as unknown[]).filter((x): x is string => typeof x === 'string')
      : topics

    const publishedAt = new Date(now()).toISOString()
    const repoSlug = `${owner}/${repoName}`
    const record: MarketPublishedRecord = {
      repo: repoSlug,
      url: `https://github.com/${repoSlug}`,
      commitSha,
      publishedAt,
      topic: preview.topic,
    }
    writeMarketPublishedRecord(dataRoot, args.kind, args.slug, record)

    return {
      repo: repoSlug,
      repoUrl: `https://github.com/${repoSlug}`,
      branch,
      commitSha,
      topic: preview.topic,
      topics: finalTopics.length > 0 ? finalTopics : topics,
      createdRepo,
      fileCount: preview.files.length,
      publishedAt,
    }
  } finally {
    staged?.cleanup()
  }
}
