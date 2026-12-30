/**
 * marketTypes — the renderer-side view models of the Community Market.
 *
 * why: every market channel on the preload bridge (`marketList`, `marketReadme`,
 *      `marketInstall`, `marketUninstall`, `marketInspectRepo`) is declared as
 *      `Promise<unknown>` because main validates the payload shape itself, so
 *      without ONE declaration of what those payloads MEAN the renderer drifts:
 *      a renamed field (`stars` vs `starCount`), a status string nobody handles
 *      (`needs_confirm` silently falling through as "installed"), or an
 *      unformatted byte count in the list. These types are the single source of
 *      truth for the Market UI, and the two pure helpers below
 *      (`formatBytes` / `pickItemDisplay`) are React-free so they are checked by
 *      `communityMarket.selfcheck.mjs` under plain Node.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/marketplace/communityMarket.selfcheck.mjs
 */
import { pickLocalizedText } from '../i18n/localizedText'

/** The three installable kinds the Market page tabs through. */
export type MarketKind = 'skill' | 'plugin' | 'bot'

/**
 * Where a Market shelf's rows come from: the Community Market (GitHub + the
 * scheduled official index) or the Steam Workshop. Renderer-side only — it never
 * leaves the page (main owns each shelf separately).
 */
export type MarketSource = 'community' | 'workshop'

/** Packaged artifact container the index hands out. */
export type MarketArtifactFormat = 'tar.gz' | 'zip'

export interface MarketArtifact {
  url: string
  format: MarketArtifactFormat
  sha256?: string
  size?: number
  stripTopDir?: boolean
}

/** One row of the market list, already joined with the local install state. */
export interface MarketItemView {
  id: string
  kind: MarketKind
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
  version: string
  author?: string
  official: boolean
  repo?: string
  url?: string
  subpath?: string
  icon?: string
  stars?: number
  pushedAt?: string
  releaseTag?: string
  commitSha?: string
  platforms?: string[]
  permissions?: string[]
  capabilities?: string[]
  steamItemId?: string
  installed: boolean
  installedSource?: 'official' | 'community' | 'direct' | 'steam' | 'local'
  installedVersion?: string
  installedCommitSha?: string
  installedBotId?: string
  updateAvailable: boolean
  platformSupported: boolean
  artifactSize?: number
}

export interface MarketListResponse {
  items: MarketItemView[]
  platform: string
  officialGenerated?: string
  taggedGenerated?: string
  source: 'remote' | 'cache' | 'bundled'
  offlineFallback: boolean
  warning?: string
}

export type MarketScanLevel = 'warn' | 'note'

export type MarketScanFindingKind =
  | 'hidden'
  | 'download'
  | 'credentials'
  | 'secret'
  | 'network'
  | 'program'
  | 'sensitive_file'

export interface MarketScanFinding {
  kind: MarketScanFindingKind
  level: MarketScanLevel
  file: string
  line?: number
  text: string
}

/** The static-scan verdict main returns with `needs_confirm`. */
export interface MarketSafetyReport {
  risk: 'clean' | 'note' | 'warn'
  packageHash: string
  findings: MarketScanFinding[]
  permissions: string[]
  capabilities: string[]
  fileCount: number
  scannedBytes: number
}

/**
 * A package discovered by inspecting an arbitrary GitHub repository. It is a
 * list row WITHOUT the local install state (nothing is installed yet) plus the
 * per-platform artifacts `marketInstall({ directItem })` consumes verbatim.
 */
export type MarketDirectCandidate = Omit<
  MarketItemView,
  'updateAvailable' | 'installedSource' | 'installedVersion' | 'installedCommitSha' | 'installedBotId'
> & { artifacts: Record<string, MarketArtifact> }

export interface MarketInspectRepoResponse {
  repo: string
  url: string
  ref: string
  commitSha: string
  items: MarketDirectCandidate[]
}

export type MarketInstallResponse =
  | {
      status: 'needs_confirm'
      itemId: string
      kind: MarketKind
      slug: string
      official: boolean
      repo?: string
      url?: string
      scan: MarketSafetyReport
    }
  | {
      status: 'installed' | 'already_installed'
      itemId: string
      kind: MarketKind
      slug: string
      botId?: string
      pluginsChanged?: boolean
    }

export interface MarketUninstallResponse {
  status: 'uninstalled'
  kind: MarketKind
  slug: string
  preservedBot?: boolean
}

export interface MarketReadmeResponse {
  markdown: string
  truncated: boolean
  sourceUrl?: string
}

/**
 * Human byte size for a list row / drawer header: `12 KB`, `292 MB`.
 * An absent, zero, negative or non-finite size renders as an empty string so the
 * caller can drop the chip instead of printing `NaN KB`.
 */
export function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${Math.round(mb)} MB`
  return `${(mb / 1024).toFixed(1)} GB`
}

/** The localized display name of a market row (`name` for zh*, `nameEn` otherwise). */
export function pickItemDisplay(
  item: Pick<MarketItemView, 'name' | 'nameEn'>,
  locale: string,
): string {
  return pickLocalizedText(locale, item.name, item.nameEn) ?? item.name
}

/** The localized one-line description of a market row, or '' when it has none. */
export function pickItemDescription(
  item: Pick<MarketItemView, 'description' | 'descriptionEn'>,
  locale: string,
): string {
  return pickLocalizedText(locale, item.description, item.descriptionEn) ?? ''
}

/** `owner/repo` → browseable URL; an already-absolute URL is passed through. */
export function repoUrl(repo: string | undefined): string | undefined {
  const raw = (repo ?? '').trim().replace(/\.git$/i, '')
  if (!raw) return undefined
  if (/^https?:\/\//i.test(raw)) return raw
  return `https://github.com/${raw.replace(/^\/+/, '')}`
}

// ── Route A publishing (per-bot Credentials Vault + publish modal) ───────────

export type MarketGitHubCredentialChoice = {
  botId: string
  botName: string
  credentialId: string
  label: string
  allowedDomains: string[]
  authScheme: 'bearer'
  updatedAt: number
}

export type MarketGitHubBotSummary = {
  id: string
  name: string
}

export type MarketGitHubCredentialsResponse = {
  bots: MarketGitHubBotSummary[]
  credentials: MarketGitHubCredentialChoice[]
}

export type MarketGitHubVerifyResult = {
  valid: boolean
  login?: string
  name?: string
  avatarUrl?: string
  scopes?: string[]
  message?: string
}

export interface MarketPublishedRecord {
  repo: string
  url: string
  commitSha: string
  publishedAt: string
  topic: 'fatiao-skill' | 'fatiao-plugin' | 'fatiao-bot'
}

export interface MarketPublishCandidate {
  kind: MarketKind
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
  version?: string
  lastPublished?: MarketPublishedRecord
}

export interface MarketPublishFinding {
  code: string
  file: string
  line?: number
  detail: string
}

export interface MarketPublishFileEntry {
  path: string
  size: number
  sha256: string
}

export interface MarketPublishPreviewArgs {
  kind: MarketKind
  slug: string
  repoName?: string
  description?: string
  license?: string
  generateReadme?: boolean
}

export interface MarketPublishPreview {
  kind: MarketKind
  slug: string
  packageHash: string
  topic: 'fatiao-skill' | 'fatiao-plugin' | 'fatiao-bot'
  suggestedRepoName: string
  targetRepo?: string
  files: MarketPublishFileEntry[]
  totalBytes: number
  strippedFiles: string[]
  passed: boolean
  blockedFindings: MarketPublishFinding[]
  warnings: MarketPublishFinding[]
  readmePreview?: string
}

export interface MarketPublishArgs {
  botId: string
  credentialId: string
  kind: MarketKind
  slug: string
  repoName: string
  description?: string
  license?: string
  commitMessage?: string
  generateReadme?: boolean
  confirmHash: string
  confirmed: true
}

export interface MarketPublishResult {
  repo: string
  repoUrl: string
  branch: string
  commitSha: string
  topic: 'fatiao-skill' | 'fatiao-plugin' | 'fatiao-bot'
  topics: string[]
  createdRepo: boolean
  fileCount: number
  publishedAt: string
}
