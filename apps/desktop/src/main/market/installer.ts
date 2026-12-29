import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchBlockedDoc,
  fetchMarketSnapshot,
  isMarketBlocked,
  selectArtifactForPlatform,
} from './catalog'
import {
  downloadArtifactToFile,
  extractArchiveSafe,
  MAX_DOWNLOAD_BYTES,
  MAX_EXTRACT_BYTES,
  MAX_EXTRACT_ENTRIES,
} from './archive'
import { scanPackageDir } from './scanner'
import type {
  MarketCatalogItem,
  MarketInstallArgs,
  MarketInstallResponse,
  MarketItemView,
  MarketKind,
  MarketListResponse,
  MarketSafetyReport,
  MarketUninstallResponse,
} from './types'
import { comparePkgVersions } from '../workshop/workshopVersion'
import {
  clearSkillTombstone,
  importSkillDir,
  isSafeSlug as isSafeSkillSlug,
  listSkills,
  removeSkill,
  setInstalledFromMarketplace,
} from '../skillsStore'
import {
  clearPluginTombstone,
  importPluginDir,
  isSafeSlug as isSafePluginSlug,
  listPlugins,
  pluginsRoot,
} from '../pluginsStore'
import { RETIRED_BUNDLED_SLUGS } from '../seedPlugins'
import { getBot } from '../bots/store'
import {
  importBotWorkshopPackage,
  readSubscriptions,
  restoreParkedPluginState,
} from '../workshop/workshopInstall'

export type InstalledMarketRecord = {
  id: string
  kind: MarketKind
  slug: string
  source: 'official' | 'community' | 'direct'
  version: string
  commitSha?: string
  sha256?: string
  repo?: string
  botId?: string
  installedAt: string
}

type MarketLedger = {
  version: 1
  items: Record<string, InstalledMarketRecord>
}

export class MarketError extends Error {
  fatiaoCode: string
  constructor(fatiaoCode: string, message: string) {
    super(message)
    this.name = 'MarketError'
    this.fatiaoCode = fatiaoCode
  }
}

const LEDGER_RELATIVE = join('agent', 'market-installed.json')
const STAGE_TTL_MS = 10 * 60 * 1000
const STAGE_MAX_ENTRIES = 8

function ledgerPath(dataRoot: string): string {
  return join(dataRoot, LEDGER_RELATIVE)
}

function readLedger(dataRoot: string): MarketLedger {
  const file = ledgerPath(dataRoot)
  try {
    if (!existsSync(file)) return { version: 1, items: {} }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, items: {} }
    }
    const obj = raw as Record<string, unknown>
    if (!obj.items || typeof obj.items !== 'object' || Array.isArray(obj.items)) {
      return { version: 1, items: {} }
    }
    const items: Record<string, InstalledMarketRecord> = {}
    for (const [id, value] of Object.entries(obj.items as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const rec = value as Partial<InstalledMarketRecord>
      if (
        typeof rec.kind !== 'string' ||
        (rec.kind !== 'skill' && rec.kind !== 'plugin' && rec.kind !== 'bot') ||
        typeof rec.slug !== 'string' ||
        typeof rec.version !== 'string'
      ) {
        continue
      }
      items[id] = {
        id: typeof rec.id === 'string' ? rec.id : id,
        kind: rec.kind,
        slug: rec.slug,
        source:
          rec.source === 'official' || rec.source === 'community' || rec.source === 'direct'
            ? rec.source
            : 'community',
        version: rec.version,
        ...(typeof rec.commitSha === 'string' ? { commitSha: rec.commitSha } : {}),
        ...(typeof rec.sha256 === 'string' ? { sha256: rec.sha256 } : {}),
        ...(typeof rec.repo === 'string' ? { repo: rec.repo } : {}),
        ...(typeof rec.botId === 'string' ? { botId: rec.botId } : {}),
        installedAt:
          typeof rec.installedAt === 'string' ? rec.installedAt : new Date(0).toISOString(),
      }
    }
    return { version: 1, items }
  } catch {
    return { version: 1, items: {} }
  }
}

function writeLedger(dataRoot: string, ledger: MarketLedger): void {
  const file = ledgerPath(dataRoot)
  mkdirSync(join(dataRoot, 'agent'), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8')
  renameSync(tmp, file)
}

export function readInstalledMarketRecords(
  dataRoot: string,
): Record<string, InstalledMarketRecord> {
  return readLedger(dataRoot).items
}

function findCachedMarketItem(dataRoot: string, id: string): MarketCatalogItem | null {
  for (const name of ['official.json', 'tagged.json']) {
    try {
      const raw = JSON.parse(
        readFileSync(join(dataRoot, 'cache', 'market', name), 'utf8'),
      ) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const items = (raw as Record<string, unknown>).items
      if (!Array.isArray(items)) continue
      for (const item of items) {
        if (item && typeof item === 'object' && (item as MarketCatalogItem).id === id) {
          return item as MarketCatalogItem
        }
      }
    } catch {
      // next cache file
    }
  }
  return null
}

type StageEntry = {
  dir: string
  packageRoot: string
  slug: string
  packageHash: string
  archiveSha256: string
  createdAt: number
}

const stagingCache = new Map<string, StageEntry>()

function removeStageDir(entry: { dir: string }): void {
  try {
    rmSync(entry.dir, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

function cleanStageCache(nowMs: number): void {
  for (const [key, entry] of [...stagingCache.entries()]) {
    if (nowMs - entry.createdAt > STAGE_TTL_MS) {
      stagingCache.delete(key)
      removeStageDir(entry)
    }
  }
  while (stagingCache.size > STAGE_MAX_ENTRIES) {
    const oldest = [...stagingCache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
    if (!oldest) break
    stagingCache.delete(oldest[0])
    removeStageDir(oldest[1])
  }
}

function putStageEntry(key: string, entry: StageEntry, nowMs: number): void {
  const existing = stagingCache.get(key)
  if (existing && existing.dir !== entry.dir) {
    stagingCache.delete(key)
    removeStageDir(existing)
  }
  stagingCache.set(key, entry)
  cleanStageCache(nowMs)
}

export function __resetMarketStagingCacheForTests(): void {
  for (const entry of stagingCache.values()) removeStageDir(entry)
  stagingCache.clear()
}

function findPackageRoot(stageDir: string, marker: string): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: stageDir, depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!
    const markerPath = join(dir, marker)
    try {
      if (existsSync(markerPath) && statSync(markerPath).isFile()) return dir
    } catch {
      // continue
    }
    if (depth >= 6) continue
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === 'node_modules') continue
      queue.push({ dir: join(dir, ent.name), depth: depth + 1 })
    }
  }
  return null
}

export function resolvePackageRoot(stageDir: string, marker: string): string {
  const root = findPackageRoot(stageDir, marker)
  if (!root) throw new MarketError('E_MARKET_NO_PACKAGE', `package marker ${marker} not found`)
  return root
}

function normalizeDirectItem(raw: MarketCatalogItem): MarketCatalogItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MarketError('E_MARKET_INVALID_ITEM', 'invalid direct market item')
  }
  const item = raw as MarketCatalogItem
  if (item.kind !== 'skill' && item.kind !== 'plugin' && item.kind !== 'bot') {
    throw new MarketError('E_MARKET_INVALID_ITEM', 'invalid direct market item kind')
  }
  if (
    typeof item.id !== 'string' ||
    !item.id ||
    typeof item.slug !== 'string' ||
    !item.slug ||
    typeof item.name !== 'string' ||
    !item.name ||
    typeof item.version !== 'string' ||
    !item.version ||
    !item.artifacts ||
    typeof item.artifacts !== 'object' ||
    Array.isArray(item.artifacts)
  ) {
    throw new MarketError('E_MARKET_INVALID_ITEM', 'invalid direct market item fields')
  }
  return { ...item, official: false }
}

function versionsEqual(a: string, b: string): boolean {
  const cmp = comparePkgVersions(a, b)
  return cmp === null ? a === b : cmp === 0
}

function markerFor(kind: MarketKind): string {
  if (kind === 'skill') return 'SKILL.md'
  if (kind === 'plugin') return 'plugin.json'
  return 'bot.json'
}

function validateSlug(kind: MarketKind, slug: string): void {
  if (kind === 'skill') {
    if (!isSafeSkillSlug(slug)) throw new MarketError('E_MARKET_INVALID_SLUG', `invalid skill slug: ${slug}`)
    return
  }
  if (kind === 'plugin') {
    if (!isSafePluginSlug(slug)) throw new MarketError('E_MARKET_INVALID_SLUG', `invalid plugin slug: ${slug}`)
    if (RETIRED_BUNDLED_SLUGS.has(slug)) {
      throw new MarketError('E_PLUGIN_RESERVED_SLUG', `retired host-integrated plugin: ${slug}`)
    }
    return
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(slug)) {
    throw new MarketError('E_MARKET_INVALID_SLUG', `invalid bot slug: ${slug}`)
  }
}

function selectedArtifactFor(item: MarketCatalogItem) {
  return selectArtifactForPlatform(item.artifacts)
}

function isInstalledOnDisk(
  dataRoot: string,
  item: MarketCatalogItem,
  prior: InstalledMarketRecord | undefined,
): boolean {
  if (item.kind === 'skill') {
    return listSkills(dataRoot).some((row) => row.slug === item.slug)
  }
  if (item.kind === 'plugin') {
    return listPlugins(dataRoot).some((row) => row.slug === item.slug)
  }
  if (!prior?.botId) return false
  try {
    return Boolean(getBot(dataRoot, prior.botId))
  } catch {
    return false
  }
}

export async function listMarketItems(
  dataRoot: string,
  args: { kind: MarketKind; forceRefresh?: boolean },
  opts: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<MarketListResponse> {
  const snapshot = await fetchMarketSnapshot(dataRoot, {
    forceRefresh: args.forceRefresh,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  })
  const merged: MarketCatalogItem[] = []
  const seenIds = new Set<string>()
  for (const item of snapshot.official.items) {
    if (seenIds.has(item.id)) continue
    if (isMarketBlocked(item.repo, item.id, snapshot.blocked)) continue
    seenIds.add(item.id)
    merged.push(item)
  }
  for (const item of snapshot.tagged.items) {
    if (seenIds.has(item.id)) continue
    if (isMarketBlocked(item.repo, item.id, snapshot.blocked)) continue
    seenIds.add(item.id)
    merged.push(item)
  }

  const ledger = readLedger(dataRoot)
  const skillsBySlug = new Map(listSkills(dataRoot).map((row) => [row.slug, row]))
  const pluginsBySlug = new Map(listPlugins(dataRoot).map((row) => [row.slug, row]))
  const subscriptions = readSubscriptions(dataRoot)
  const botCache = new Map<string, ReturnType<typeof getBot>>()
  const hasBot = (botId: string | undefined): boolean => {
    if (!botId) return false
    if (!botCache.has(botId)) {
      try {
        botCache.set(botId, getBot(dataRoot, botId))
      } catch {
        botCache.set(botId, undefined)
      }
    }
    return Boolean(botCache.get(botId))
  }

  const items: MarketItemView[] = []
  for (const item of merged) {
    if (item.kind !== args.kind) continue
    const rec = ledger.items[item.id]
    const artifact = selectedArtifactFor(item)
    let installed = false
    let installedSource: MarketItemView['installedSource']
    let installedVersion: string | undefined
    let installedCommitSha: string | undefined
    let installedBotId: string | undefined
    let updateAvailable = false

    if (item.kind === 'skill') {
      const row = skillsBySlug.get(item.slug)
      installed = Boolean(row)
      if (installed && rec) {
        if (rec.commitSha) installedCommitSha = rec.commitSha
        if (rec.version) installedVersion = rec.version
        installedSource = rec.source
        const commitChanged = Boolean(
          item.commitSha && rec.commitSha && item.commitSha !== rec.commitSha,
        )
        const shaChanged = Boolean(
          artifact?.sha256 && rec.sha256 && artifact.sha256 !== rec.sha256,
        )
        const versionCmp = comparePkgVersions(item.version, rec.version)
        const versionChanged = versionCmp !== null && versionCmp > 0
        updateAvailable = commitChanged || shaChanged || versionChanged
      } else if (installed) {
        installedSource =
          item.steamItemId && subscriptions[item.steamItemId] ? 'steam' : 'local'
      }
    } else if (item.kind === 'plugin') {
      const row = pluginsBySlug.get(item.slug)
      installed = Boolean(row)
      if (row) installedVersion = row.version
      if (installed && rec) {
        installedSource = rec.source
        if (rec.commitSha) installedCommitSha = rec.commitSha
      } else if (installed) {
        installedSource =
          item.steamItemId && subscriptions[item.steamItemId] ? 'steam' : 'local'
      }
      const versionCmp = row ? comparePkgVersions(item.version, row.version ?? item.version) : null
      const versionNewer = row && versionCmp !== null ? versionCmp > 0 : false
      const ledgerCommitChanged = Boolean(
        rec && item.commitSha && rec.commitSha && item.commitSha !== rec.commitSha,
      )
      const ledgerShaChanged = Boolean(
        rec && artifact?.sha256 && rec.sha256 && artifact.sha256 !== rec.sha256,
      )
      updateAvailable = installed && (versionNewer || ledgerCommitChanged || ledgerShaChanged)
    } else {
      if (rec?.botId && hasBot(rec.botId)) {
        installed = true
        installedBotId = rec.botId
        installedSource = rec.source
        installedVersion = rec.version
        installedCommitSha = rec.commitSha
      }
      if (item.steamItemId) {
        const sub = subscriptions[item.steamItemId]
        if (sub && hasBot(sub.slug)) {
          installed = true
          installedBotId = installedBotId ?? sub.slug
          installedSource = installedSource ?? 'steam'
        }
      }
      if (installed && rec) {
        const commitChanged = Boolean(
          item.commitSha && rec.commitSha && item.commitSha !== rec.commitSha,
        )
        const shaChanged = Boolean(
          artifact?.sha256 && rec.sha256 && artifact.sha256 !== rec.sha256,
        )
        const versionCmp = comparePkgVersions(item.version, rec.version)
        const versionChanged = versionCmp !== null && versionCmp > 0
        updateAvailable = commitChanged || shaChanged || versionChanged
      }
    }

    items.push({
      ...item,
      installed,
      ...(installedSource ? { installedSource } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      ...(installedCommitSha ? { installedCommitSha } : {}),
      ...(installedBotId ? { installedBotId } : {}),
      updateAvailable,
      platformSupported: artifact !== null,
      ...(artifact?.size !== undefined ? { artifactSize: artifact.size } : {}),
    })
  }

  return {
    items,
    platform: `${process.platform}-${process.arch}`,
    ...(snapshot.official.generated ? { officialGenerated: snapshot.official.generated } : {}),
    ...(snapshot.tagged.generated ? { taggedGenerated: snapshot.tagged.generated } : {}),
    source: snapshot.source,
    offlineFallback: snapshot.offlineFallback,
    ...(snapshot.warning ? { warning: snapshot.warning } : {}),
  }
}

export async function installMarketItem(
  dataRoot: string,
  args: MarketInstallArgs,
  opts: { fetchImpl?: typeof fetch; now?: () => number; forceRefresh?: boolean } = {},
): Promise<MarketInstallResponse> {
  const fetchImpl = opts.fetchImpl
  const nowFn = opts.now ?? (() => Date.now())

  let item: MarketCatalogItem
  let blockedDoc
  if (args.directItem) {
    item = normalizeDirectItem(args.directItem)
    blockedDoc = await fetchBlockedDoc(dataRoot, { fetchImpl })
  } else {
    if (!args.itemId) {
      throw new MarketError('E_MARKET_INVALID_ITEM', 'itemId or directItem is required')
    }
    const snapshot = await fetchMarketSnapshot(dataRoot, {
      forceRefresh: opts.forceRefresh,
      fetchImpl,
      now: opts.now,
    })
    blockedDoc = snapshot.blocked
    const found =
      snapshot.official.items.find((x) => x.id === args.itemId) ??
      snapshot.tagged.items.find((x) => x.id === args.itemId)
    if (!found) {
      const cachedItem = findCachedMarketItem(dataRoot, args.itemId)
      if (
        (cachedItem && isMarketBlocked(cachedItem.repo, cachedItem.id, blockedDoc)) ||
        isMarketBlocked(undefined, args.itemId, blockedDoc)
      ) {
        throw new MarketError('E_MARKET_BLOCKED', `market item is blocked: ${args.itemId}`)
      }
      throw new MarketError('E_MARKET_NOT_FOUND', `market item not found: ${args.itemId}`)
    }
    item = found
    if (args.kind && item.kind !== args.kind) {
      throw new MarketError('E_MARKET_NOT_FOUND', `market item kind mismatch: ${args.itemId}`)
    }
  }

  if (isMarketBlocked(item.repo, item.id, blockedDoc)) {
    throw new MarketError('E_MARKET_BLOCKED', `market item is blocked: ${item.id}`)
  }

  const artifact = selectedArtifactFor(item)
  if (!artifact) {
    throw new MarketError(
      'E_MARKET_PLATFORM_UNSUPPORTED',
      `no artifact for ${process.platform}-${process.arch}: ${item.id}`,
    )
  }
  validateSlug(item.kind, item.slug)

  const ledger = readLedger(dataRoot)
  const prior = ledger.items[item.id]
  const isSameInstalled = (): boolean => {
    if (!prior) return false
    if (!isInstalledOnDisk(dataRoot, item, prior)) return false
    const sameVersion = versionsEqual(item.version, prior.version)
    const sameCommit = !item.commitSha || !prior.commitSha || item.commitSha === prior.commitSha
    const sameSha =
      !artifact.sha256 || !prior.sha256 || artifact.sha256.toLowerCase() === prior.sha256.toLowerCase()
    return sameVersion && sameCommit && sameSha
  }
  const alreadyInstalledResponse: MarketInstallResponse | null =
    !args.reinstall && prior && item.official && isSameInstalled()
      ? {
          status: 'already_installed',
          itemId: item.id,
          kind: item.kind,
          slug: item.slug,
          ...(prior.botId ? { botId: prior.botId } : {}),
        }
      : null
  if (alreadyInstalledResponse) return alreadyInstalledResponse

  const normalizedConfirm = args.confirmHash?.trim().toLowerCase()
  let stageDir: string | null = null
  let cleanupDir: string | null = null
  let packageRoot = ''
  let packageHash = ''
  let archiveSha256 = ''
  let reusedEntry: StageEntry | null = null

  if (!item.official && args.confirmed === true) {
    cleanStageCache(nowFn())
    const cached = stagingCache.get(item.id)
    if (cached) {
      stagingCache.delete(item.id)
      const matches = normalizedConfirm === undefined || cached.packageHash.toLowerCase() === normalizedConfirm
      if (matches) reusedEntry = cached
      else removeStageDir(cached)
    }
  }

  try {
    if (reusedEntry) {
      stageDir = reusedEntry.dir
      cleanupDir = reusedEntry.dir
      packageRoot = reusedEntry.packageRoot
      packageHash = reusedEntry.packageHash
      archiveSha256 = reusedEntry.archiveSha256
    } else {
      stageDir = mkdtempSync(join(tmpdir(), 'fatiao-market-stage-'))
      cleanupDir = stageDir
      const archivePath = join(stageDir, 'archive')
      const extractDir = join(stageDir, 'extract')
      const download = await downloadArtifactToFile(artifact.url, archivePath, {
        expectedSha256: artifact.sha256,
        maxBytes: MAX_DOWNLOAD_BYTES,
        fetchImpl,
      })
      archiveSha256 = download.sha256
      await extractArchiveSafe(archivePath, artifact.format, extractDir, {
        stripTopDir: artifact.stripTopDir,
        subpath: item.subpath || undefined,
        maxBytes: MAX_EXTRACT_BYTES,
        maxEntries: MAX_EXTRACT_ENTRIES,
      })
      packageRoot = resolvePackageRoot(extractDir, markerFor(item.kind))
      if (item.kind === 'plugin') {
        let manifest: unknown
        try {
          manifest = JSON.parse(readFileSync(join(packageRoot, 'plugin.json'), 'utf8')) as unknown
        } catch {
          throw new MarketError(
            'E_MARKET_SLUG_MISMATCH',
            `plugin manifest unreadable for ${item.slug}`,
          )
        }
        const manifestId =
          manifest && typeof manifest === 'object' && !Array.isArray(manifest)
            ? (manifest as { id?: unknown }).id
            : undefined
        if (typeof manifestId !== 'string' || manifestId !== item.slug) {
          throw new MarketError(
            'E_MARKET_SLUG_MISMATCH',
            `plugin manifest id ${String(manifestId)} does not match item slug ${item.slug}`,
          )
        }
      }
      if (!item.official) {
        const scan = scanPackageDir(packageRoot, item.kind)
        packageHash = scan.packageHash
        if (args.confirmed !== true) {
          const entry: StageEntry = {
            dir: stageDir,
            packageRoot,
            slug: item.slug,
            packageHash,
            archiveSha256,
            createdAt: nowFn(),
          }
          putStageEntry(item.id, entry, nowFn())
          cleanupDir = null
          const response: MarketInstallResponse = {
            status: 'needs_confirm',
            itemId: item.id,
            kind: item.kind,
            slug: item.slug,
            official: false,
            ...(item.repo ? { repo: item.repo } : {}),
            ...(item.url ? { url: item.url } : {}),
            scan,
          }
          return response
        }
        if (normalizedConfirm !== undefined && packageHash.toLowerCase() !== normalizedConfirm) {
          throw new MarketError(
            'E_MARKET_HASH_CHANGED',
            `package hash changed: expected ${normalizedConfirm}, got ${packageHash}`,
          )
        }
      }
    }

    if (
      !item.official &&
      args.confirmed === true &&
      normalizedConfirm !== undefined &&
      packageHash.toLowerCase() !== normalizedConfirm
    ) {
      throw new MarketError(
        'E_MARKET_HASH_CHANGED',
        `package hash changed: expected ${normalizedConfirm}, got ${packageHash}`,
      )
    }

    if (!item.official && !args.reinstall && prior && isSameInstalled()) {
      return {
        status: 'already_installed',
        itemId: item.id,
        kind: item.kind,
        slug: item.slug,
        ...(prior.botId ? { botId: prior.botId } : {}),
      }
    }

    let botId: string | undefined
    let pluginsChanged: boolean | undefined

    if (item.kind === 'skill') {
      clearSkillTombstone(dataRoot, item.slug)
      importSkillDir(dataRoot, packageRoot, { preferredSlug: item.slug })
      setInstalledFromMarketplace(dataRoot, item.slug, true)
    } else if (item.kind === 'plugin') {
      clearPluginTombstone(dataRoot, item.slug)
      const destDir = join(pluginsRoot(dataRoot), item.slug)
      let parked: string | null = null
      if (existsSync(destDir)) {
        try {
          const rt = await import('../pluginRuntime')
          await rt.deactivatePackBackend(item.slug)
        } catch (err) {
          console.warn(
            `[market] backend dispose before replacing ${item.slug} failed:`,
            err instanceof Error ? err.message : String(err),
          )
        }
        parked = `${destDir}.bak-${Date.now()}`
        renameSync(destDir, parked)
      }
      try {
        importPluginDir(dataRoot, packageRoot, { preferredSlug: item.slug })
        if (parked) {
          restoreParkedPluginState(parked, destDir)
          rmSync(parked, { recursive: true, force: true })
        }
      } catch (err) {
        try {
          rmSync(destDir, { recursive: true, force: true })
          if (parked && existsSync(parked)) renameSync(parked, destDir)
        } catch {
          // best effort restore
        }
        throw err
      }
      try {
        const rt = await import('../pluginRuntime')
        const ready = await rt.reloadPackBackend(dataRoot, item.slug)
        if (!ready) console.warn(`[market] backend not ready after installing ${item.slug}`)
      } catch (err) {
        console.warn(
          `[market] backend reload for ${item.slug} failed:`,
          err instanceof Error ? err.message : String(err),
        )
      }
    } else {
      let availableProviderIds: Set<string> | undefined
      try {
        const modelAuth = await import('../agent/modelAuth')
        const runtime = await modelAuth.getModelAuthRuntime()
        const ids = new Set<string>()
        for (const provider of runtime.getProviders()) ids.add(provider.id)
        availableProviderIds = ids
      } catch {
        availableProviderIds = undefined
      }
      let existingBotId: string | undefined
      const priorBotId = ledger.items[item.id]?.botId
      if (args.reinstall === true && priorBotId && priorBotId !== 'default') {
        try {
          if (getBot(dataRoot, priorBotId)) existingBotId = priorBotId
        } catch {
          // ignore invalid prior id
        }
      }
      const result = await importBotWorkshopPackage(dataRoot, packageRoot, {
        ...(existingBotId ? { existingBotId } : {}),
        ...(availableProviderIds ? { availableProviderIds } : {}),
      })
      botId = result.botId
      pluginsChanged = result.pluginsChanged
    }

    const source: InstalledMarketRecord['source'] = item.official
      ? 'official'
      : args.directItem
        ? 'direct'
        : 'community'
    const record: InstalledMarketRecord = {
      id: item.id,
      kind: item.kind,
      slug: item.slug,
      source,
      version: item.version,
      ...(item.commitSha ? { commitSha: item.commitSha } : {}),
      ...(archiveSha256 ? { sha256: archiveSha256 } : {}),
      ...(item.repo ? { repo: item.repo } : {}),
      ...(botId ? { botId } : {}),
      installedAt: new Date(nowFn()).toISOString(),
    }
    ledger.items[item.id] = record
    writeLedger(dataRoot, ledger)

    return {
      status: 'installed',
      itemId: item.id,
      kind: item.kind,
      slug: item.slug,
      ...(botId ? { botId } : {}),
      ...(pluginsChanged !== undefined ? { pluginsChanged } : {}),
    }
  } finally {
    if (cleanupDir) {
      try {
        rmSync(cleanupDir, { recursive: true, force: true })
      } catch {
        // best effort
      }
    }
  }
}

export async function uninstallMarketItem(
  dataRoot: string,
  args: { itemId?: string; kind: MarketKind; slug: string },
): Promise<MarketUninstallResponse> {
  const ledger = readLedger(dataRoot)
  let changed = false
  for (const [id, rec] of Object.entries(ledger.items)) {
    const matchesId = Boolean(args.itemId && id === args.itemId)
    const matchesSlugKind = rec.kind === args.kind && rec.slug === args.slug
    if (matchesId || matchesSlugKind) {
      delete ledger.items[id]
      changed = true
    }
  }

  if (args.kind === 'skill') {
    removeSkill(dataRoot, args.slug)
  } else if (args.kind === 'plugin') {
    const registry = await import('../pluginHost/registry')
    await registry.removeAnyPlugin(dataRoot, args.slug)
  } else {
    // Bots are user-owned local entities: removing the market record keeps the bot.
    if (changed) writeLedger(dataRoot, ledger)
    return { status: 'uninstalled', kind: 'bot', slug: args.slug, preservedBot: true }
  }

  if (changed) writeLedger(dataRoot, ledger)
  return { status: 'uninstalled', kind: args.kind, slug: args.slug }
}
