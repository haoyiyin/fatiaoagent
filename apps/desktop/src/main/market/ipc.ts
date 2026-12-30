import { createRequire } from 'node:module'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import type { BrowserWindow } from 'electron'
import { fetchMarketReadme } from './catalog'
import type { MarketInstallArgs, MarketReadmeArgs } from './types'
import {
  installMarketItem,
  listMarketItems,
  MarketError,
  uninstallMarketItem,
} from './installer'
import { inspectGitHubRepo } from './directRepo'
import {
  disconnectGitHubAuth,
  getGitHubAuthStatus,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
} from './githubAuth'
import { listPublishCandidates, stageAndScanForPublish } from './publishSanitizer'
import { publishToGitHub } from './githubPublish'
import type { MarketPublishArgs, MarketPublishPreviewArgs } from './types'

const require = createRequire(import.meta.url)

type ElectronApi = {
  ipcMain: typeof import('electron').ipcMain
  shell: typeof import('electron').shell
  BrowserWindow: typeof import('electron').BrowserWindow
}
let electronCache: ElectronApi | null = null
function getElectron(): ElectronApi {
  if (!electronCache) {
    electronCache = require('electron') as ElectronApi
  }
  return electronCache
}

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return {
    ok: false,
    message,
    ...(fatiaoCode ? { fatiaoCode } : {}),
  }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// `market:openExternal` is renderer-reachable: only https on the market hosts is
// allowed, credentials are rejected and lookalike hosts never suffix-match.
export function isAllowedMarketExternalUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  return (
    url.hostname === 'github.com' ||
    url.hostname === 'raw.githubusercontent.com' ||
    url.hostname === 'cdn.jsdelivr.net'
  )
}

const KindSchema = z.enum(['skill', 'plugin', 'bot'])

const ListSchema = z.object({
  kind: KindSchema,
  forceRefresh: z.boolean().optional(),
})

const ReadmeSchema = z.object({
  id: z.string().min(1).max(512),
  kind: KindSchema,
  slug: z.string().min(1).max(256),
  official: z.boolean(),
  repo: z.string().max(512).optional(),
  subpath: z.string().max(1024).optional(),
  commitSha: z.string().max(128).optional(),
})

const ArtifactSchema = z
  .object({
    url: z.string().min(1).max(4096),
    format: z.enum(['tar.gz', 'zip']),
    sha256: z.string().optional(),
    size: z.number().optional(),
    stripTopDir: z.boolean().optional(),
  })
  .passthrough()

const DirectItemSchema = z
  .object({
    id: z.string().min(1).max(512),
    kind: KindSchema,
    slug: z.string().min(1).max(256),
    name: z.string().min(1).max(512),
    nameEn: z.string().optional(),
    description: z.string().optional(),
    descriptionEn: z.string().optional(),
    version: z.string().min(1).max(128),
    author: z.string().optional(),
    official: z.boolean().optional(),
    repo: z.string().optional(),
    url: z.string().optional(),
    subpath: z.string().optional(),
    icon: z.string().optional(),
    stars: z.number().optional(),
    pushedAt: z.string().optional(),
    releaseTag: z.string().optional(),
    commitSha: z.string().optional(),
    platforms: z.array(z.string()).optional(),
    permissions: z.array(z.string()).optional(),
    capabilities: z.array(z.string()).optional(),
    steamItemId: z.string().optional(),
    artifacts: z.record(z.string(), ArtifactSchema),
  })
  .passthrough()

const InstallSchema = z.object({
  itemId: z.string().min(1).max(512).optional(),
  kind: KindSchema.optional(),
  directItem: DirectItemSchema.optional(),
  reinstall: z.boolean().optional(),
  confirmed: z.boolean().optional(),
  confirmHash: z.string().max(256).optional(),
})

const UninstallSchema = z.object({
  itemId: z.string().min(1).max(512).optional(),
  kind: KindSchema,
  slug: z.string().min(1).max(256),
})

const InspectRepoSchema = z.object({
  input: z.string().min(1).max(2048),
})

const OpenExternalSchema = z.object({
  url: z.string().min(1).max(4096),
})

const GitHubDeviceStartSchema = z
  .object({
    clientId: z.string().min(1).max(128).optional(),
  })
  .strict()

const GitHubDevicePollSchema = z
  .object({
    deviceCode: z.string().min(1).max(512),
    clientId: z.string().min(1).max(128).optional(),
  })
  .strict()

const PublishCandidatesSchema = z
  .object({
    kind: KindSchema,
  })
  .strict()

const PreviewPublishSchema = z
  .object({
    kind: KindSchema,
    slug: z.string().min(1).max(128),
    repoName: z.string().max(100).optional(),
    description: z.string().max(350).optional(),
    license: z.string().max(32).optional(),
    generateReadme: z.boolean().optional(),
  })
  .strict()

const PublishSchema = z
  .object({
    kind: KindSchema,
    slug: z.string().min(1).max(128),
    repoName: z.string().min(1).max(100),
    description: z.string().max(350).optional(),
    license: z.string().max(32).optional(),
    commitMessage: z.string().max(200).optional(),
    generateReadme: z.boolean().optional(),
    confirmHash: z.string().regex(/^[0-9a-f]{64}$/),
    confirmed: z.literal(true),
  })
  .strict()

function resyncFamilies(dataRoot: string): void {
  void import('../tools/familyTools')
    .then((m) => {
      m.invalidateFamilyCaches(dataRoot)
      return m.syncFamilyRegistrations(dataRoot)
    })
    .catch(() => {})
}

async function notifyPluginsAndProviders(dataRoot: string): Promise<void> {
  try {
    const [{ notifyPluginsChanged }, { syncPluginProviders }, { notifyProvidersChanged }] =
      await Promise.all([
        import('../pluginsIpc'),
        import('../agent/modelAuth'),
        import('../agent/modelAuthIpc'),
      ])
    notifyPluginsChanged()
    void syncPluginProviders(dataRoot)
      .then(() => notifyProvidersChanged())
      .catch(() => {
        /* runtime not ready */
      })
  } catch {
    // notifications are best-effort
  }
}

async function notifyBotCreated(botId: string): Promise<void> {
  try {
    const { notifyBotsChanged } = await import('../bots/ipc')
    notifyBotsChanged({ kind: 'created', botId })
  } catch {
    // renderer notification is best-effort
  }
}

export function registerMarketIpc(
  dataRoot: string,
  getMainWindow?: () => BrowserWindow | null,
): void {
  const { ipcMain, shell, BrowserWindow } = getElectron()
  const resolveMainContents = () => {
    const win = getMainWindow
      ? getMainWindow()
      : BrowserWindow.getAllWindows()[0]
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null
    return win.webContents ?? null
  }
  const untrusted = (e: { senderFrame?: unknown; sender?: unknown }): boolean => {
    const mainContents = resolveMainContents()
    return !isTrustedSender(e.senderFrame ?? e.sender, mainContents)
  }

  ipcMain.handle('market:list', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = ListSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await listMarketItems(dataRoot, parsed.data)
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:readme', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = ReadmeSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await fetchMarketReadme(dataRoot, parsed.data as MarketReadmeArgs)
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:install', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = InstallSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await installMarketItem(dataRoot, parsed.data as MarketInstallArgs)
      if (result.status === 'installed') {
        if (result.kind === 'skill') {
          resyncFamilies(dataRoot)
        } else if (result.kind === 'plugin') {
          await notifyPluginsAndProviders(dataRoot)
        } else if (result.kind === 'bot') {
          if (result.botId) await notifyBotCreated(result.botId)
          if (result.pluginsChanged) await notifyPluginsAndProviders(dataRoot)
        }
      }
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:uninstall', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = UninstallSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await uninstallMarketItem(dataRoot, parsed.data)
      if (result.kind === 'skill') resyncFamilies(dataRoot)
      else if (result.kind === 'plugin') await notifyPluginsAndProviders(dataRoot)
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:inspectRepo', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = InspectRepoSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await inspectGitHubRepo(dataRoot, parsed.data.input)
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:openExternal', async (e, params: unknown): Promise<Result<null>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    const parsed = OpenExternalSchema.safeParse(params)
    if (!parsed.success) return failure(formatZodError(parsed.error))
    if (!isAllowedMarketExternalUrl(parsed.data.url)) return failure('url not allowed')
    await shell.openExternal(parsed.data.url)
    return success(null)
  })

  ipcMain.handle('market:githubAuthStatus', async (e): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      return success(getGitHubAuthStatus(dataRoot))
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:githubDeviceStart', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = GitHubDeviceStartSchema.safeParse(params ?? {})
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(
        await startGitHubDeviceFlow(dataRoot, parsed.data.clientId ? { clientId: parsed.data.clientId } : {}),
      )
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:githubDevicePoll', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = GitHubDevicePollSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(
        await pollGitHubDeviceFlow(dataRoot, {
          deviceCode: parsed.data.deviceCode,
          ...(parsed.data.clientId ? { clientId: parsed.data.clientId } : {}),
        }),
      )
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:githubDisconnect', async (e): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      disconnectGitHubAuth(dataRoot)
      return success(getGitHubAuthStatus(dataRoot))
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:publishCandidates', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = PublishCandidatesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(listPublishCandidates(dataRoot, parsed.data.kind))
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })

  ipcMain.handle('market:previewPublish', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    let staged: ReturnType<typeof stageAndScanForPublish> | null = null
    try {
      const parsed = PreviewPublishSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      staged = stageAndScanForPublish(dataRoot, parsed.data as MarketPublishPreviewArgs)
      return success(staged.preview)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    } finally {
      staged?.cleanup()
    }
  })

  ipcMain.handle('market:publish', async (e, params: unknown): Promise<Result<unknown>> => {
    if (untrusted(e)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    try {
      const parsed = PublishSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = await publishToGitHub(dataRoot, parsed.data as MarketPublishArgs)
      return success(result)
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        err instanceof MarketError ? err.fatiaoCode : (err as { fatiaoCode?: string })?.fatiaoCode,
      )
    }
  })
}
