import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type {
  MarketArtifact,
  MarketBlockRule,
  MarketBlockedDoc,
  MarketCatalogItem,
  MarketOfficialDoc,
  MarketReadmeArgs,
  MarketReadmeResponse,
  MarketTaggedDoc,
} from './types'

export const MARKET_REPO = 'haoyiyin/fatiaoagent-market'
export const MARKET_CACHE_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 8_000
const MAX_README_BYTES = 200 * 1024

const HERE: string = import.meta.dirname ?? process.cwd()

export function marketCdnBase(): string {
  return (
    process.env.FATIAO_MARKET_CDN_BASE_URL ||
    `https://cdn.jsdelivr.net/gh/${MARKET_REPO}`
  ).replace(/\/+$/, '')
}

export function marketRawBase(): string {
  return (
    process.env.FATIAO_MARKET_RAW_BASE_URL ||
    `https://raw.githubusercontent.com/${MARKET_REPO}`
  ).replace(/\/+$/, '')
}

export function isMarketBlocked(
  repo: string | undefined,
  id: string | undefined,
  blocked: MarketBlockedDoc | null | undefined,
): boolean {
  if (!blocked || !Array.isArray(blocked.rules) || blocked.rules.length === 0) return false
  const normalizeRepo = (value: string): string =>
    value
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase()
  const repoNorm = repo ? normalizeRepo(repo) : ''
  const ownerNorm = repoNorm.includes('/') ? repoNorm.split('/')[0] : ''
  const idNorm = (id ?? '').trim().toLowerCase()

  for (const rule of blocked.rules) {
    if (!rule || typeof rule.value !== 'string') continue
    const value = normalizeRepo(rule.value)
    if (!value) continue
    if (rule.type === 'repo' && repoNorm && repoNorm === value) return true
    if (rule.type === 'owner' && ownerNorm && ownerNorm === value) return true
    if (rule.type === 'id' && idNorm && idNorm === rule.value.trim().toLowerCase()) return true
  }
  return false
}

export function currentPlatformKey(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`
}

export function selectArtifactForPlatform(
  artifacts: Record<string, MarketArtifact> | undefined,
  platform: string = process.platform,
  arch: string = process.arch,
): MarketArtifact | null {
  if (!artifacts || typeof artifacts !== 'object') return null
  const exact = artifacts[`${platform}-${arch}`]
  if (exact) return exact
  const any = artifacts.any
  if (any) return any
  if (platform === 'win32' && arch === 'arm64' && artifacts['win32-x64']) {
    return artifacts['win32-x64']
  }
  return null
}

/** Exact canonical sanitizer mirrored from fatiaoagent-market/scripts/crawl-tagged.mjs. */
export function readmeKeyFor(id: string, repo = '', subpath = ''): string {
  let base = String(id ?? '').trim()
  if (base.startsWith('github:')) base = base.slice(7)
  if (!base && repo) base = `${repo}${subpath ? `:${subpath}` : ''}`
  base = base
    .replace(/\\/g, '/')
    .replace(/\/+/g, '__')
    .replace(/[:]+/g, '__')
    .replace(/[^A-Za-z0-9._@+-]+/g, '_')
    .replace(/_{3,}/g, '__')
    .replace(/^[_ .-]+|[_ .-]+$/g, '')
  if (!base) base = 'readme'
  if (base.length > 180) base = base.slice(0, 180).replace(/[_ .-]+$/g, '')
  return base || 'readme'
}

function marketCacheDir(dataRoot: string): string {
  return join(dataRoot, 'cache', 'market')
}

function marketCacheFile(dataRoot: string, name: string): string {
  return join(marketCacheDir(dataRoot), name)
}

function writeDiskJson(dataRoot: string, name: string, value: unknown): void {
  try {
    const file = marketCacheFile(dataRoot, name)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch {
    // cache writes are best-effort; installs still work from the remote copy
  }
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return raw as Record<string, unknown>
  } catch {
    return null
  }
}

function normalizeOfficialDoc(raw: unknown): MarketOfficialDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== undefined && obj.version !== 1) return null
  if (!Array.isArray(obj.items)) return null
  return {
    version: 1,
    generated: typeof obj.generated === 'string' ? obj.generated : '',
    items: obj.items.filter(
      (x): x is MarketCatalogItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)),
    ),
  }
}

function normalizeTaggedDoc(raw: unknown): MarketTaggedDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== undefined && obj.version !== 1) return null
  if (!Array.isArray(obj.items)) return null
  return {
    version: 1,
    read: typeof obj.read === 'number' && Number.isFinite(obj.read) ? obj.read : 0,
    generated: typeof obj.generated === 'string' ? obj.generated : '',
    items: obj.items.filter(
      (x): x is MarketCatalogItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)),
    ),
  }
}

function normalizeBlockedDoc(raw: unknown): MarketBlockedDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== undefined && obj.version !== 1) return null
  if (!Array.isArray(obj.rules)) return null
  const rules = obj.rules.filter((r): r is MarketBlockRule => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return false
    const rule = r as Record<string, unknown>
    return (
      (rule.type === 'repo' || rule.type === 'owner' || rule.type === 'id') &&
      typeof rule.value === 'string'
    )
  })
  return {
    version: 1,
    updated: typeof obj.updated === 'string' ? obj.updated : '',
    rules,
  }
}

function findBundledFile(fileName: string): string | null {
  const candidates: string[] = []
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) candidates.push(join(resourcesPath, 'market', fileName))
  for (const base of [process.cwd(), HERE]) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'market', fileName))
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

function readBundledJson(fileName: string): unknown | null {
  const file = findBundledFile(fileName)
  if (!file) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    return null
  }
}

async function fetchJsonWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
): Promise<unknown | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) return null
    return (await res.json()) as unknown
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

type FileSource = 'remote' | 'cache' | 'bundled'

type Snapshot = {
  official: MarketOfficialDoc
  tagged: MarketTaggedDoc
  blocked: MarketBlockedDoc
  source: 'remote' | 'cache' | 'bundled'
  offlineFallback: boolean
  warning?: string
}

const memoryCache = new Map<string, { at: number; value: Snapshot }>()

export function __resetMarketMemoryCacheForTests(): void {
  memoryCache.clear()
}

function sanitizeItems(doc: { items: MarketCatalogItem[] }, blocked: MarketBlockedDoc): void {
  doc.items = doc.items
    .filter((item) => !isMarketBlocked(item.repo, item.id, blocked))
    .map((item) => {
      if (typeof item.icon === 'string' && item.icon.toLowerCase().startsWith('data:')) {
        const { icon: _icon, ...rest } = item
        return rest as MarketCatalogItem
      }
      return item
    })
}

function offlineMode(): boolean {
  return process.env.FATIAO_MARKET_OFFLINE === '1'
}

export async function fetchMarketSnapshot(
  dataRoot: string,
  opts: { forceRefresh?: boolean; fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<Snapshot> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => Date.now())
  const cacheKey = [
    resolve(dataRoot),
    marketCdnBase(),
    marketRawBase(),
    offlineMode() ? 'offline' : 'online',
  ].join('|')

  if (!opts.forceRefresh) {
    const hit = memoryCache.get(cacheKey)
    if (hit && now() - hit.at < MARKET_CACHE_TTL_MS) return hit.value
  }

  const cdn = marketCdnBase()
  const raw = marketRawBase()
  const warnings: string[] = []
  const offline = offlineMode()
  const perFile: Record<'official' | 'tagged' | 'blocked', FileSource> = {
    official: 'bundled',
    tagged: 'bundled',
    blocked: 'bundled',
  }

  const loadFile = async <T>(
    key: 'official' | 'tagged' | 'blocked',
    fileName: string,
    urls: string[],
    normalize: (rawDoc: unknown) => T | null,
    fallback: () => T,
  ): Promise<T> => {
    if (!offline) {
      for (const url of urls) {
        const remote = await fetchJsonWithTimeout(url, fetchImpl)
        if (remote !== null) {
          const normalized = normalize(remote)
          if (normalized) {
            writeDiskJson(dataRoot, fileName, remote)
            perFile[key] = 'remote'
            return normalized
          }
        }
      }
    }
    const cached = readJsonObject(marketCacheFile(dataRoot, fileName))
    if (cached) {
      const normalized = normalize(cached)
      if (normalized) {
        perFile[key] = 'cache'
        return normalized
      }
    }
    const bundled = readBundledJson(fileName)
    if (bundled !== null) {
      const normalized = normalize(bundled)
      if (normalized) {
        perFile[key] = 'bundled'
        return normalized
      }
    }
    if (!offline) warnings.push(`${fileName}: remote unavailable, using fallback`)
    perFile[key] = 'bundled'
    return fallback()
  }

  const official = await loadFile(
    'official',
    'official.json',
    [`${cdn}@main/official.json`, `${raw}/main/official.json`],
    normalizeOfficialDoc,
    () => ({ version: 1, generated: '', items: [] }),
  )
  const tagged = await loadFile(
    'tagged',
    'tagged.json',
    [`${cdn}@dist/tagged.json`, `${raw}/dist/tagged.json`],
    normalizeTaggedDoc,
    () => ({ version: 1, read: 0, generated: '', items: [] }),
  )
  const blocked = await loadFile(
    'blocked',
    'blocked.json',
    [`${cdn}@main/blocked.json`, `${raw}/main/blocked.json`],
    normalizeBlockedDoc,
    () => ({ version: 1, updated: '', rules: [] }),
  )

  sanitizeItems(official, blocked)
  sanitizeItems(tagged, blocked)

  const source: Snapshot['source'] = perFile.official
  const offlineFallback =
    offline || perFile.official !== 'remote' || perFile.tagged !== 'remote' || perFile.blocked !== 'remote'
  if (offline) warnings.push('market offline mode: using local snapshots')
  const snapshot: Snapshot = {
    official,
    tagged,
    blocked,
    source,
    offlineFallback,
    ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
  }
  memoryCache.set(cacheKey, { at: now(), value: snapshot })
  return snapshot
}

export async function fetchBlockedDoc(
  dataRoot: string,
  opts: { forceRefresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<MarketBlockedDoc> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const offline = offlineMode()
  const cdn = marketCdnBase()
  const raw = marketRawBase()
  if (!offline) {
    for (const url of [`${cdn}@main/blocked.json`, `${raw}/main/blocked.json`]) {
      const remote = await fetchJsonWithTimeout(url, fetchImpl)
      if (remote !== null) {
        const normalized = normalizeBlockedDoc(remote)
        if (normalized) {
          writeDiskJson(dataRoot, 'blocked.json', remote)
          return normalized
        }
      }
    }
  }
  const cached = normalizeBlockedDoc(readJsonObject(marketCacheFile(dataRoot, 'blocked.json')))
  if (cached) return cached
  const bundled = normalizeBlockedDoc(readBundledJson('blocked.json'))
  if (bundled) return bundled
  return { version: 1, updated: '', rules: [] }
}

function truncateReadme(markdown: string): { markdown: string; truncated: boolean } {
  const buf = Buffer.from(markdown, 'utf8')
  if (buf.length <= MAX_README_BYTES) return { markdown, truncated: false }
  let end = MAX_README_BYTES
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { markdown: buf.subarray(0, end).toString('utf8'), truncated: true }
}

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchMarketReadme(
  _dataRoot: string,
  args: MarketReadmeArgs,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<MarketReadmeResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const cdn = marketCdnBase()
  const raw = marketRawBase()
  const urls: string[] = []
  if (args.official) {
    const kind = encodeURIComponent(args.kind)
    const slug = encodeURIComponent(args.slug)
    urls.push(`${cdn}@dist/official-readmes/${kind}/${slug}.md`)
    urls.push(`${raw}/dist/official-readmes/${kind}/${slug}.md`)
  } else {
    const key = readmeKeyFor(args.id, args.repo ?? '', args.subpath ?? '')
    urls.push(`${cdn}@dist/readmes/${key}.md`)
    urls.push(`${raw}/dist/readmes/${key}.md`)
    if (args.repo) {
      const repo = args.repo.replace(/^\/+|\/+$/g, '')
      const ref = encodeURIComponent(args.commitSha || 'HEAD')
      const sub = args.subpath
        ? args.subpath
            .split('/')
            .filter(Boolean)
            .map(encodeURIComponent)
            .join('/') + '/'
        : ''
      const base = `https://raw.githubusercontent.com/${repo}/${ref}/${sub}`
      urls.push(`${base}README.md`)
      urls.push(`${base}SKILL.md`)
    }
  }
  for (const url of urls) {
    const text = await fetchText(url, fetchImpl)
    if (text !== null) {
      const truncated = truncateReadme(text)
      return { ...truncated, sourceUrl: url }
    }
  }
  return { markdown: '', truncated: false }
}
