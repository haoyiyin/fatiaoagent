import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchBlockedDoc, isMarketBlocked, selectArtifactForPlatform } from './catalog'
import type {
  MarketArtifact,
  MarketCatalogItem,
  MarketDirectCandidate,
  MarketInspectRepoResponse,
  MarketKind,
} from './types'

type ParsedRepoInput = { owner: string; repo: string; ref?: string; subpath?: string }

type RepoError = Error & { fatiaoCode: string; code: string }

function repoError(code: string, message: string): RepoError {
  const err = new Error(message) as RepoError
  err.fatiaoCode = code
  err.code = code
  return err
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]+$/
const SAFE_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

function validOwnerRepo(owner: string, repo: string): boolean {
  if (!OWNER_RE.test(owner)) return false
  if (!REPO_RE.test(repo)) return false
  if (repo === '.' || repo === '..' || repo.includes('..')) return false
  return true
}

function normalizeSubpath(raw: string | undefined): string | undefined | null {
  if (raw === undefined || raw === '') return undefined
  if (raw.includes('\0') || raw.includes('\\')) return null
  const trimmed = raw.replace(/^\/+|\/+$/g, '')
  if (!trimmed) return undefined
  const parts = trimmed.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || /^[A-Za-z]:/.test(p))) return null
  return parts.join('/')
}

function validRef(raw: string): boolean {
  if (!raw || raw.length > 200) return false
  if (/[\0\r\n\\]/.test(raw)) return false
  if (raw.includes('..')) return false
  if (raw.startsWith('/') || raw.endsWith('/')) return false
  return true
}

export function parseGitHubRepoInput(raw: string): ParsedRepoInput | null {
  if (typeof raw !== 'string') return null
  const input = raw.trim()
  if (!input) return null

  if (/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    let url: URL
    try {
      url = new URL(input)
    } catch {
      return null
    }
    if (url.protocol !== 'https:') return null
    if (url.hostname.toLowerCase() !== 'github.com') return null
    if (url.username !== '' || url.password !== '') return null
    if (url.port !== '') return null
    const rawSegments = url.pathname.split('/').filter(Boolean)
    if (rawSegments.length < 2) return null
    let segments: string[]
    try {
      segments = rawSegments.map((s) => decodeURIComponent(s))
    } catch {
      return null
    }
    let owner = segments[0]
    let repo = segments[1]
    if (repo.toLowerCase().endsWith('.git')) repo = repo.slice(0, -4)
    if (!validOwnerRepo(owner, repo)) return null
    let ref: string | undefined
    let subpath: string | undefined
    if (segments.length > 2) {
      if (segments[2] !== 'tree' || segments.length < 4) return null
      ref = segments[3]
      if (!validRef(ref)) return null
      const sub = normalizeSubpath(segments.slice(4).join('/'))
      if (sub === null) return null
      subpath = sub
    }
    return { owner, repo, ...(ref ? { ref } : {}), ...(subpath ? { subpath } : {}) }
  }

  let base = input
  let ref: string | undefined
  const hashAt = base.indexOf('#')
  if (hashAt >= 0) {
    ref = base.slice(hashAt + 1).trim()
    base = base.slice(0, hashAt).trim()
    if (!validRef(ref)) return null
  }
  const parts = base.split('/')
  if (parts.length !== 2) return null
  const owner = parts[0]
  let repo = parts[1]
  if (repo.toLowerCase().endsWith('.git')) repo = repo.slice(0, -4)
  if (!validOwnerRepo(owner, repo)) return null
  return { owner, repo, ...(ref ? { ref } : {}) }
}

// ── GitHub API / raw helpers ────────────────────────────────────────────────

type FetchResult = { ok: boolean; status: number; text: string }

async function fetchTextWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  headers: Record<string, string>,
): Promise<FetchResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal, redirect: 'follow' })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text }
  } catch {
    return { ok: false, status: 0, text: '' }
  } finally {
    clearTimeout(timer)
  }
}

function isFallbackHttpStatus(status: number): boolean {
  return status === 0 || status === 403 || status === 429 || (status >= 500 && status <= 599)
}

function isRateLimitStatus(status: number): boolean {
  return status === 403 || status === 429
}

export function parseGitUploadPackRefs(body: string): {
  headSha?: string
  defaultBranch?: string
  refs: Map<string, string>
} {
  const refs = new Map<string, string>()
  let headSha: string | undefined
  let defaultBranch: string | undefined
  const buf = Buffer.from(body, 'utf8')
  let pos = 0
  while (pos + 4 <= buf.length) {
    const lenHex = buf.subarray(pos, pos + 4).toString('ascii')
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) break
    const len = parseInt(lenHex, 16)
    if (len === 0) {
      pos += 4
      continue
    }
    if (len < 4 || pos + len > buf.length) break
    const payload = buf.subarray(pos + 4, pos + len).toString('utf8')
    pos += len
    const nulIdx = payload.indexOf('\0')
    const refPartRaw = nulIdx >= 0 ? payload.slice(0, nulIdx) : payload
    const caps = nulIdx >= 0 ? payload.slice(nulIdx + 1) : ''
    if (caps && defaultBranch === undefined) {
      const symref = /(?:^|\s)symref=HEAD:refs\/heads\/([^\s]+)/.exec(caps)
      if (symref) defaultBranch = symref[1]
    }
    const refPart = refPartRaw.replace(/\r?\n$/, '')
    if (!refPart || refPart.startsWith('#')) continue
    const m = /^([0-9a-fA-F]{40}) ([^\s]+)$/.exec(refPart)
    if (!m) continue
    const sha = m[1].toLowerCase()
    const name = m[2]
    refs.set(name, sha)
    if (name === 'HEAD') headSha = sha
  }
  return {
    ...(headSha ? { headSha } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    refs,
  }
}

async function resolveRepoViaGitSmartHttp(
  gitBase: string,
  fullName: string,
  explicitRef: string | undefined,
  fetchImpl: typeof fetch,
): Promise<
  | { ok: true; commitSha: string; defaultBranch: string; ref: string }
  | { ok: false; notFound?: boolean; status: number }
> {
  const url = `${gitBase}/${fullName}.git/info/refs?service=git-upload-pack`
  const res = await fetchTextWithTimeout(url, fetchImpl, {
    'User-Agent': 'fatiaoagent-market',
  })
  if (res.status === 404) return { ok: false, notFound: true, status: 404 }
  if (!res.ok) return { ok: false, status: res.status }

  const parsed = parseGitUploadPackRefs(res.text)
  const defaultBranch = parsed.defaultBranch || 'main'
  const ref = explicitRef || defaultBranch
  let commitSha: string | undefined

  if (explicitRef) {
    if (/^[0-9a-f]{40}$/i.test(explicitRef)) {
      commitSha = explicitRef.toLowerCase()
    } else {
      commitSha =
        parsed.refs.get(`refs/heads/${explicitRef}`) ??
        parsed.refs.get(`refs/tags/${explicitRef}^{}`) ??
        parsed.refs.get(`refs/tags/${explicitRef}`) ??
        parsed.refs.get(explicitRef)
    }
  } else {
    commitSha = parsed.headSha ?? parsed.refs.get(`refs/heads/${defaultBranch}`)
  }

  if (!commitSha) return { ok: false, status: res.status }
  return { ok: true, commitSha, defaultBranch, ref }
}

function parseSkillFrontmatter(text: string): {
  name: string
  description: string
  version: string
  nameEn?: string
  descriptionEn?: string
} | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return null
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return null
  const fields: Record<string, string> = {}
  for (let i = 1; i < end; i++) {
    const line = lines[i]
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!m) continue
    let value = m[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (value === '>' || value === '|') {
      const parts: string[] = []
      let j = i + 1
      while (j < end && /^\s+/.test(lines[j])) {
        parts.push(lines[j].trim())
        j++
      }
      value = parts.join(' ').trim()
      i = j - 1
    }
    fields[m[1]] = value
  }
  const name = fields.name?.trim() ?? ''
  const description = fields.description?.trim() ?? ''
  if (!SAFE_SLUG_RE.test(name) || !description) return null
  return {
    name,
    description,
    version: fields.version?.trim() || '0.0.0',
    ...(fields.nameEn ? { nameEn: fields.nameEn } : {}),
    ...(fields.descriptionEn ? { descriptionEn: fields.descriptionEn } : {}),
  }
}

function validBotSlug(raw: string): string | null {
  const base = raw
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64)
  return base && /^[A-Za-z0-9_-]+$/.test(base) ? base : null
}

function detectPlatformFromAssetName(name: string): string {
  const lower = name.toLowerCase()
  for (const platform of [
    'darwin-arm64',
    'darwin-x64',
    'win32-arm64',
    'win32-x64',
    'linux-arm64',
    'linux-x64',
  ]) {
    if (lower.includes(platform)) return platform
  }
  if (/(darwin|macos|osx|mac)[-_ .]?(arm64|aarch64)/.test(lower)) return 'darwin-arm64'
  if (/(darwin|macos|osx|mac)[-_ .]?(x64|x86_64|amd64|intel)/.test(lower)) return 'darwin-x64'
  if (/(win32|windows|win)[-_ .]?(arm64|aarch64)/.test(lower)) return 'win32-arm64'
  if (/(win32|windows|win)[-_ .]?(x64|x86_64|amd64)/.test(lower)) return 'win32-x64'
  if (/linux[-_ .]?(arm64|aarch64)/.test(lower)) return 'linux-arm64'
  if (/linux[-_ .]?(x64|x86_64|amd64)/.test(lower)) return 'linux-x64'
  return 'any'
}

function isChecksumAssetName(name: string): boolean {
  const base = name.split('/').pop()?.toLowerCase() ?? ''
  return (
    /^(sha256sums?|checksums?|checksums\.txt)(\.txt)?$/.test(base) ||
    /\.(sha256|sha256sum|sha512|md5|sig)$/.test(base)
  )
}

function parseSha256Sums(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const standard = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line)
    if (standard) {
      let name = standard[2].trim()
      if (name.startsWith('./')) name = name.slice(2)
      out[name] = standard[1].toLowerCase()
      continue
    }
    const bsd = /^SHA256\s*\((.+)\)\s*=\s*([0-9a-fA-F]{64})$/i.exec(line)
    if (bsd) out[bsd[1].trim()] = bsd[2].toLowerCase()
  }
  return out
}

function digestFromAsset(digest: unknown): string | null {
  if (typeof digest !== 'string') return null
  const m = /^(?:sha256:)?([0-9a-fA-F]{64})$/i.exec(digest.trim())
  return m ? m[1].toLowerCase() : null
}

function readLedgerRecords(dataRoot: string): Record<string, { kind: string; slug: string; botId?: string }> {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataRoot, 'agent', 'market-installed.json'), 'utf8'),
    ) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const items = (raw as Record<string, unknown>).items
    if (!items || typeof items !== 'object' || Array.isArray(items)) return {}
    return items as Record<string, { kind: string; slug: string; botId?: string }>
  } catch {
    return {}
  }
}

function isCandidateInstalled(
  dataRoot: string,
  item: MarketCatalogItem,
  ledger: Record<string, { kind: string; slug: string; botId?: string }>,
): boolean {
  const rec = ledger[item.id]
  if (rec) {
    if (item.kind === 'bot') return Boolean(rec.botId)
    return true
  }
  if (item.kind === 'skill') {
    return existsSync(join(dataRoot, 'agent', 'skills', item.slug, 'SKILL.md'))
  }
  if (item.kind === 'plugin') {
    return existsSync(join(dataRoot, 'agent', 'plugins', item.slug, 'plugin.json'))
  }
  return false
}

export async function inspectGitHubRepo(
  dataRoot: string,
  input: string,
  opts: {
    fetchImpl?: typeof fetch
    apiBaseUrl?: string
    rawBaseUrl?: string
    codeloadBaseUrl?: string
    gitBaseUrl?: string
  } = {},
): Promise<MarketInspectRepoResponse> {
  const parsed = parseGitHubRepoInput(input)
  if (!parsed) throw repoError('E_MARKET_INVALID_REPO', 'invalid GitHub repository reference')
  const { owner, repo, ref: explicitRef, subpath: explicitSubpath } = parsed
  const fullName = `${owner}/${repo}`
  const fetchImpl = opts.fetchImpl ?? fetch
  const apiBase = (opts.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const rawBase = (opts.rawBaseUrl ?? 'https://raw.githubusercontent.com').replace(/\/+$/, '')
  const codeloadBase = (opts.codeloadBaseUrl ?? 'https://codeload.github.com').replace(/\/+$/, '')
  const gitBase = (opts.gitBaseUrl ?? 'https://github.com').replace(/\/+$/, '')

  const blocked = await fetchBlockedDoc(dataRoot, { fetchImpl })
  if (isMarketBlocked(fullName, '', blocked)) {
    throw repoError('E_MARKET_BLOCKED', `repository is blocked: ${fullName}`)
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'fatiaoagent-market',
  }
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`

  let repoInfo: Record<string, unknown> = {}
  let defaultBranch = 'main'
  let ref = explicitRef || defaultBranch
  let commitSha = ''
  let apiRateLimited = false

  const repoRes = await fetchTextWithTimeout(`${apiBase}/repos/${owner}/${repo}`, fetchImpl, headers)
  if (repoRes.ok) {
    try {
      const parsedInfo = JSON.parse(repoRes.text) as unknown
      if (!parsedInfo || typeof parsedInfo !== 'object' || Array.isArray(parsedInfo)) {
        throw new Error('bad repo json')
      }
      repoInfo = parsedInfo as Record<string, unknown>
    } catch {
      throw repoError('E_MARKET_FETCH_FAILED', `invalid repository metadata for ${fullName}`)
    }
    defaultBranch =
      typeof repoInfo.default_branch === 'string' && repoInfo.default_branch
        ? repoInfo.default_branch
        : 'main'
    ref = explicitRef || defaultBranch
    const commitRes = await fetchTextWithTimeout(
      `${apiBase}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
      fetchImpl,
      headers,
    )
    if (commitRes.ok) {
      let commitData: Record<string, unknown>
      try {
        const parsedCommit = JSON.parse(commitRes.text) as unknown
        if (!parsedCommit || typeof parsedCommit !== 'object' || Array.isArray(parsedCommit)) {
          throw new Error('bad commit json')
        }
        commitData = parsedCommit as Record<string, unknown>
      } catch {
        throw repoError('E_MARKET_FETCH_FAILED', `invalid commit metadata for ${fullName}@${ref}`)
      }
      commitSha =
        typeof commitData.sha === 'string'
          ? commitData.sha
          : typeof (commitData.commit as { sha?: unknown } | undefined)?.sha === 'string'
            ? String((commitData.commit as { sha: string }).sha)
            : ''
      if (!commitSha) throw repoError('E_MARKET_FETCH_FAILED', `commit sha missing for ${fullName}@${ref}`)
    } else if (isFallbackHttpStatus(commitRes.status)) {
      if (isRateLimitStatus(commitRes.status)) apiRateLimited = true
      const viaGit = await resolveRepoViaGitSmartHttp(
        gitBase,
        fullName,
        explicitRef,
        fetchImpl,
      )
      if (!viaGit.ok) {
        throw repoError(
          'E_MARKET_FETCH_FAILED',
          `failed to resolve ref ${ref} (HTTP ${commitRes.status})`,
        )
      }
      commitSha = viaGit.commitSha
      defaultBranch = viaGit.defaultBranch || defaultBranch
      ref = explicitRef || defaultBranch
    } else {
      throw repoError(
        'E_MARKET_FETCH_FAILED',
        `failed to resolve ref ${ref} (HTTP ${commitRes.status})`,
      )
    }
  } else if (isFallbackHttpStatus(repoRes.status)) {
    if (isRateLimitStatus(repoRes.status)) apiRateLimited = true
    const viaGit = await resolveRepoViaGitSmartHttp(gitBase, fullName, explicitRef, fetchImpl)
    if (!viaGit.ok) {
      if (viaGit.notFound) {
        throw repoError(
          'E_MARKET_NO_PACKAGE',
          `failed to fetch repository ${fullName} (HTTP 404)`,
        )
      }
      throw repoError(
        'E_MARKET_FETCH_FAILED',
        `failed to fetch repository ${fullName} (HTTP ${repoRes.status})`,
      )
    }
    commitSha = viaGit.commitSha
    defaultBranch = viaGit.defaultBranch || 'main'
    ref = explicitRef || defaultBranch
  } else {
    throw repoError(
      repoRes.status === 404 ? 'E_MARKET_NO_PACKAGE' : 'E_MARKET_FETCH_FAILED',
      `failed to fetch repository ${fullName} (HTTP ${repoRes.status})`,
    )
  }

  const rawUrl = (relPath: string): string =>
    `${rawBase}/${fullName}/${commitSha}/${relPath
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/')}`
  const getRaw = async (relPath: string): Promise<string | null> => {
    const res = await fetchTextWithTimeout(rawUrl(relPath), fetchImpl, headers)
    return res.ok ? res.text : null
  }

  const joinSubpath = (subpath: string, file: string): string =>
    subpath ? `${subpath}/${file}` : file

  type Draft = Omit<MarketCatalogItem, 'id' | 'artifacts'> & {
    subpath: string
    permissions?: string[]
    capabilities?: string[]
  }
  const drafts: Draft[] = []

  const evaluate = async (
    kind: MarketKind,
    subpath: string,
  ): Promise<Draft | null> => {
    const slugBase = subpath ? subpath.split('/').filter(Boolean).pop() || repo : repo
    if (kind === 'skill') {
      const text = await getRaw(joinSubpath(subpath, 'SKILL.md'))
      if (!text) return null
      const fm = parseSkillFrontmatter(text)
      if (!fm) return null
      return {
        kind: 'skill',
        slug: fm.name,
        name: fm.name,
        ...(fm.nameEn ? { nameEn: fm.nameEn } : {}),
        description: fm.description,
        ...(fm.descriptionEn ? { descriptionEn: fm.descriptionEn } : {}),
        version: fm.version,
        official: false,
        subpath,
      }
    }
    if (kind === 'plugin') {
      const text = await getRaw(joinSubpath(subpath, 'plugin.json'))
      if (!text) return null
      let manifest: Record<string, unknown>
      try {
        const parsedManifest = JSON.parse(text) as unknown
        if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
          return null
        }
        manifest = parsedManifest as Record<string, unknown>
      } catch {
        return null
      }
      if (manifest.api !== 2 || typeof manifest.id !== 'string' || !SAFE_SLUG_RE.test(manifest.id)) {
        return null
      }
      if (
        typeof manifest.name !== 'string' ||
        !manifest.name.trim() ||
        typeof manifest.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)
      ) {
        return null
      }
      const permissions = Array.isArray(manifest.permissions)
        ? manifest.permissions.filter((x): x is string => typeof x === 'string')
        : []
      const capabilities =
        manifest.capabilities &&
        typeof manifest.capabilities === 'object' &&
        !Array.isArray(manifest.capabilities)
          ? Object.keys(manifest.capabilities as Record<string, unknown>)
          : []
      return {
        kind: 'plugin',
        slug: manifest.id,
        name: manifest.name,
        ...(typeof manifest.nameEn === 'string' ? { nameEn: manifest.nameEn } : {}),
        ...(typeof manifest.description === 'string' ? { description: manifest.description } : {}),
        ...(typeof manifest.descriptionEn === 'string'
          ? { descriptionEn: manifest.descriptionEn }
          : {}),
        version: manifest.version,
        official: false,
        subpath,
        permissions,
        capabilities,
      }
    }
    // bot
    const text = await getRaw(joinSubpath(subpath, 'bot.json'))
    if (!text) return null
    let manifest: Record<string, unknown>
    try {
      const parsedManifest = JSON.parse(text) as unknown
      if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
        return null
      }
      manifest = parsedManifest as Record<string, unknown>
    } catch {
      return null
    }
    if (manifest.version !== 1 || typeof manifest.name !== 'string' || !manifest.name.trim()) {
      return null
    }
    if (
      !Array.isArray(manifest.enabledSkills) ||
      !manifest.enabledSkills.every((s) => typeof s === 'string' && SAFE_SLUG_RE.test(s)) ||
      !Array.isArray(manifest.enabledPlugins) ||
      !manifest.enabledPlugins.every((s) => typeof s === 'string' && SAFE_SLUG_RE.test(s))
    ) {
      return null
    }
    const slug = validBotSlug(slugBase)
    if (!slug) return null
    return {
      kind: 'bot',
      slug,
      name: manifest.name,
      ...(typeof manifest.description === 'string'
        ? { description: manifest.description }
        : {}),
      version: typeof manifest.version === 'string' ? manifest.version : '1.0.0',
      official: false,
      subpath,
    }
  }

  let declared: Array<{ kind: MarketKind; path: string }> | null = null
  if (!explicitSubpath) {
    const marketText = await getRaw('fatiao-market.json')
    if (marketText) {
      try {
        const parsedMulti = JSON.parse(marketText) as unknown
        if (parsedMulti && typeof parsedMulti === 'object' && !Array.isArray(parsedMulti)) {
          const obj = parsedMulti as Record<string, unknown>
          if (obj.version === 1 && Array.isArray(obj.items) && obj.items.length > 0 && obj.items.length <= 64) {
            const seen = new Set<string>()
            const list: Array<{ kind: MarketKind; path: string }> = []
            let ok = true
            for (const rawItem of obj.items) {
              if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
                ok = false
                break
              }
              const entry = rawItem as Record<string, unknown>
              if (entry.kind !== 'skill' && entry.kind !== 'plugin' && entry.kind !== 'bot') {
                ok = false
                break
              }
              if (typeof entry.path !== 'string') {
                ok = false
                break
              }
              const norm = normalizeSubpath(entry.path)
              if (!norm) {
                ok = false
                break
              }
              const key = `${entry.kind}:${norm}`
              if (seen.has(key)) {
                ok = false
                break
              }
              seen.add(key)
              list.push({ kind: entry.kind, path: norm })
            }
            if (ok) declared = list
          }
        }
      } catch {
        // invalid fatiao-market.json falls through to root inspection
      }
    }
  }

  if (declared) {
    for (const entry of declared) {
      const draft = await evaluate(entry.kind, entry.path)
      if (draft) drafts.push(draft)
    }
  } else {
    const basePath = explicitSubpath ?? ''
    for (const kind of ['plugin', 'skill', 'bot'] as MarketKind[]) {
      const draft = await evaluate(kind, basePath)
      if (draft) drafts.push(draft)
    }
  }

  if (drafts.length === 0) {
    throw repoError('E_MARKET_NO_PACKAGE', `no Fatiao skill, plugin, or bot found in ${fullName}`)
  }

  const ledger = readLedgerRecords(dataRoot)
  const rootCount = drafts.filter((d) => !d.subpath).length
  const usedIds = new Set<string>()
  const items: MarketDirectCandidate[] = []

  const ownerInfo = repoInfo.owner as Record<string, unknown> | undefined
  const ownerLogin =
    typeof ownerInfo?.login === 'string'
      ? ownerInfo.login
      : typeof repoInfo.full_name === 'string' && repoInfo.full_name.includes('/')
        ? repoInfo.full_name.split('/')[0]
        : owner
  const avatarRaw = typeof ownerInfo?.avatar_url === 'string' ? ownerInfo.avatar_url : ''
  const icon = /^https:\/\//i.test(avatarRaw) ? avatarRaw : undefined
  const stars =
    typeof repoInfo.stargazers_count === 'number' && Number.isInteger(repoInfo.stargazers_count)
      ? repoInfo.stargazers_count
      : undefined
  const pushedAt = typeof repoInfo.pushed_at === 'string' ? repoInfo.pushed_at : undefined
  const htmlUrl =
    typeof repoInfo.html_url === 'string' && repoInfo.html_url
      ? repoInfo.html_url
      : `https://github.com/${fullName}`

  let releaseFetched = false
  let releaseData: Record<string, unknown> | null = null
  let sumsTextFetched = false
  let sumsText: string | null = null

  const loadRelease = async (): Promise<Record<string, unknown> | null> => {
    if (releaseFetched) return releaseData
    releaseFetched = true
    if (apiRateLimited) return null
    const res = await fetchTextWithTimeout(
      `${apiBase}/repos/${owner}/${repo}/releases/latest`,
      fetchImpl,
      headers,
    )
    if (!res.ok) return null
    try {
      const parsedRelease = JSON.parse(res.text) as unknown
      if (!parsedRelease || typeof parsedRelease !== 'object' || Array.isArray(parsedRelease)) {
        return null
      }
      const rel = parsedRelease as Record<string, unknown>
      if (rel.draft === true || rel.prerelease === true) return null
      releaseData = rel
      return rel
    } catch {
      return null
    }
  }

  const resolveArtifacts = async (
    draft: Draft,
    isSingleRoot: boolean,
  ): Promise<{ artifacts: Record<string, MarketArtifact>; releaseTag?: string }> => {
    if (isSingleRoot) {
      const release = await loadRelease()
      if (release) {
        const assets = Array.isArray(release.assets)
          ? (release.assets as unknown[]).filter(
              (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'),
            )
          : []
        const archiveAssets = assets.filter((asset) => {
          const name = typeof asset.name === 'string' ? asset.name : ''
          if (!name || isChecksumAssetName(name)) return false
          if (!/\.(?:tar\.gz|tgz|zip)$/i.test(name)) return false
          if (asset.size !== undefined && asset.size !== null) {
            const size = Number(asset.size)
            if (!Number.isFinite(size) || size <= 0 || size > 2 * 1024 * 1024 * 1024) return false
          }
          return true
        })
        const needsSums = archiveAssets.some((asset) => !digestFromAsset(asset.digest))
        let sums: Record<string, string> | null = null
        if (needsSums && !sumsTextFetched) {
          sumsTextFetched = true
          const sumsAsset = assets.find((asset) => {
            const name = typeof asset.name === 'string' ? asset.name : ''
            return /^sha256sums(\.txt)?$/i.test(name)
          })
          const sumsUrl =
            typeof sumsAsset?.browser_download_url === 'string'
              ? sumsAsset.browser_download_url
              : typeof sumsAsset?.download_url === 'string'
                ? sumsAsset.download_url
                : typeof sumsAsset?.url === 'string'
                  ? sumsAsset.url
                  : ''
          if (sumsUrl) {
            const r = await fetchTextWithTimeout(sumsUrl, fetchImpl, headers)
            if (r.ok) sumsText = r.text
          }
        }
        if (needsSums && sumsText) sums = parseSha256Sums(sumsText)
        const artifacts: Record<string, MarketArtifact> = {}
        for (const asset of archiveAssets) {
          const name = String(asset.name)
          const platform = detectPlatformFromAssetName(name)
          if (artifacts[platform]) continue
          const url =
            typeof asset.browser_download_url === 'string' && asset.browser_download_url
              ? asset.browser_download_url
              : typeof asset.download_url === 'string' && asset.download_url
                ? asset.download_url
                : typeof asset.url === 'string' && asset.url
                  ? asset.url
                  : ''
          if (!url) continue
          let sha256 = digestFromAsset(asset.digest)
          if (!sha256 && sums) sha256 = sums[name] ?? sums[name.split('/').pop() ?? ''] ?? null
          const format: MarketArtifact['format'] = name.toLowerCase().endsWith('.zip')
            ? 'zip'
            : 'tar.gz'
          const artifact: MarketArtifact = {
            url,
            format,
            stripTopDir: false,
            ...(sha256 ? { sha256 } : {}),
          }
          if (asset.size !== undefined && asset.size !== null) {
            const size = Number(asset.size)
            if (Number.isInteger(size) && size > 0 && size <= 2 * 1024 * 1024 * 1024) {
              artifact.size = size
            }
          }
          artifacts[platform] = artifact
        }
        if (Object.keys(artifacts).length > 0) {
          const releaseTag =
            typeof release.tag_name === 'string' && release.tag_name
              ? release.tag_name
              : undefined
          return { artifacts, ...(releaseTag ? { releaseTag } : {}) }
        }
      }
    }
    return {
      artifacts: {
        any: {
          url: `${codeloadBase}/${fullName}/tar.gz/${commitSha}`,
          format: 'tar.gz',
          stripTopDir: true,
        },
      },
    }
  }

  for (const draft of drafts) {
    const { subpath, ...base } = draft
    let id: string
    if (subpath) id = `github:${fullName}:${subpath}`
    else if (rootCount > 1) id = `github:${fullName}:${draft.kind}`
    else id = `github:${fullName}`
    if (usedIds.has(id)) id = `${id}:${draft.kind}`
    usedIds.add(id)
    if (isMarketBlocked(fullName, id, blocked)) continue

    const isSingleRoot = !subpath && drafts.length === 1
    const { artifacts, releaseTag } = await resolveArtifacts(draft, isSingleRoot)
    const item: MarketCatalogItem = {
      ...base,
      ...(subpath ? { subpath } : {}),
      id,
      author: ownerLogin,
      official: false,
      repo: fullName,
      url: htmlUrl,
      ...(icon ? { icon } : {}),
      ...(stars !== undefined ? { stars } : {}),
      ...(pushedAt ? { pushedAt } : {}),
      ...(releaseTag ? { releaseTag } : {}),
      commitSha,
      platforms: Object.keys(artifacts),
      artifacts,
    }
    const selected = selectArtifactForPlatform(item.artifacts)
    items.push({
      ...item,
      installed: isCandidateInstalled(dataRoot, item, ledger),
      platformSupported: selected !== null,
      ...(selected?.size !== undefined ? { artifactSize: selected.size } : {}),
    })
  }

  if (items.length === 0) {
    throw repoError('E_MARKET_NO_PACKAGE', `no installable Fatiao package found in ${fullName}`)
  }

  return {
    repo: fullName,
    url: htmlUrl,
    ref,
    commitSha,
    items,
  }
}
