// Community Market shared vocabulary. Pure types + constants only: no electron,
// no filesystem side effects — safe to import from selfchecks and both seats.

export type MarketKind = 'skill' | 'plugin' | 'bot'

export type MarketArtifactFormat = 'tar.gz' | 'zip'

export type MarketArtifact = {
  url: string
  format: MarketArtifactFormat
  sha256?: string
  size?: number
  stripTopDir?: boolean
}

export type MarketCatalogItem = {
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
  artifacts: Record<string, MarketArtifact>
}

export type MarketOfficialDoc = {
  version: number
  generated: string
  items: MarketCatalogItem[]
}

export type MarketTaggedDoc = {
  version: number
  read: number
  generated: string
  items: MarketCatalogItem[]
}

export type MarketBlockRule = {
  type: 'repo' | 'owner' | 'id'
  value: string
  reason?: string
  addedAt?: string
}

export type MarketBlockedDoc = {
  version: number
  updated: string
  rules: MarketBlockRule[]
}

export type MarketItemView = Omit<MarketCatalogItem, 'artifacts'> & {
  installed: boolean
  installedSource?: 'official' | 'community' | 'direct' | 'steam' | 'local'
  installedVersion?: string
  installedCommitSha?: string
  installedBotId?: string
  updateAvailable: boolean
  platformSupported: boolean
  artifactSize?: number
}

export type MarketListResponse = {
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

export type MarketScanFinding = {
  kind: MarketScanFindingKind
  level: MarketScanLevel
  file: string
  line?: number
  text: string
}

export type MarketSafetyReport = {
  risk: 'clean' | 'note' | 'warn'
  packageHash: string
  findings: MarketScanFinding[]
  permissions: string[]
  capabilities: string[]
  fileCount: number
  scannedBytes: number
}

export type MarketDirectCandidate = MarketCatalogItem & {
  installed: boolean
  platformSupported: boolean
  artifactSize?: number
}

export type MarketInspectRepoResponse = {
  repo: string
  url: string
  ref: string
  commitSha: string
  items: MarketDirectCandidate[]
}

export type MarketInstallArgs = {
  itemId?: string
  kind?: MarketKind
  directItem?: MarketCatalogItem
  reinstall?: boolean
  confirmed?: boolean
  confirmHash?: string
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

export type MarketUninstallResponse = {
  status: 'uninstalled'
  kind: MarketKind
  slug: string
  preservedBot?: boolean
}

export type MarketReadmeArgs = {
  id: string
  kind: MarketKind
  slug: string
  official: boolean
  repo?: string
  subpath?: string
  commitSha?: string
}

export type MarketReadmeResponse = {
  markdown: string
  truncated: boolean
  sourceUrl?: string
}
