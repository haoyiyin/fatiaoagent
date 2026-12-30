/**
 * Host tools for Bot-assisted Community Market publishing (Route A).
 *
 * `market.prepare_publish` only stages locally and returns a preview + hash plus
 * the ACTIVE bot's GitHub credentials from its credential vault.
 * `market.publish` is gated by a mandatory non-skippable approval in
 * `agent/toolApproval.ts`, resolves the GitHub token from the active bot's
 * credentials only, and re-runs the sanitizer + hash check before any upload.
 *
 * Per-bot isolation is structural: neither schema accepts a `botId`. The active
 * bot always comes from the host run context (`resolveActiveVaultBotId`), so a
 * credential id belonging to another bot simply does not resolve.
 */
import { z } from 'zod'
import { getTool, register } from '../tools/registry'
import type { Observation, ObservationErr, ToolDef } from '../tools/types'
import { resolveActiveVaultBotId } from '../tools/vaultTools'
import { listMarketGitHubCredentials } from './githubCredentials'
import { stageAndScanForPublish } from './publishSanitizer'
import { publishToGitHub } from './githubPublish'
import { MarketError } from './installer'

export const MARKET_PREPARE_TOOL = 'market.prepare_publish'
export const MARKET_PUBLISH_TOOL = 'market.publish'

export const MARKET_TOOL_NAMES = [MARKET_PREPARE_TOOL, MARKET_PUBLISH_TOOL] as const

const KindSchema = z.enum(['skill', 'plugin', 'bot'])
const LicenseSchema = z.enum(['MIT', 'Apache-2.0', 'GPL-3.0', 'AGPL-3.0', 'none'])

export const PreparePublishSchema = z.object({
  kind: KindSchema.describe('Package kind to publish: skill, plugin, or bot.'),
  slug: z.string().min(1).max(128).describe('Local package slug or bot id.'),
  repoName: z
    .string()
    .max(100)
    .optional()
    .describe('Optional target public GitHub repository name.'),
  description: z
    .string()
    .max(350)
    .optional()
    .describe('Optional public description used for README and repository metadata.'),
  license: LicenseSchema.optional().describe('Optional license file to generate when missing.'),
  generateReadme: z
    .boolean()
    .optional()
    .describe('Generate README.md when absent (defaults to true).'),
})

export const PublishSchema = z.object({
  kind: KindSchema.describe('Package kind to publish: skill, plugin, or bot.'),
  slug: z.string().min(1).max(128).describe('Local package slug or bot id.'),
  repoName: z
    .string()
    .min(1)
    .max(100)
    .describe('Target public GitHub repository name under the credential owner account.'),
  description: z.string().max(350).optional().describe('Optional public description.'),
  license: LicenseSchema.optional().describe('Optional license file to generate when missing.'),
  commitMessage: z.string().max(200).optional().describe('Optional git commit message.'),
  generateReadme: z.boolean().optional().describe('Generate README.md when absent.'),
  credentialId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Optional GitHub credential id from this bot's Credentials vault; auto-selected when the bot has exactly one matching GitHub credential.",
    ),
  expectedPackageHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe('packageHash from market.prepare_publish; publishing is refused if it changed.'),
})

function errorObservation(err: unknown): Observation {
  if (err instanceof MarketError) {
    return { ok: false, message: err.message, fatiaoCode: err.fatiaoCode }
  }
  const code = (err as { fatiaoCode?: unknown } | null)?.fatiaoCode
  return {
    ok: false,
    message: err instanceof Error ? err.message : String(err),
    ...(typeof code === 'string' ? { fatiaoCode: code } : {}),
  }
}

function fail(message: string, fatiaoCode?: string): ObservationErr {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}) }
}

const SETUP_HINT =
  'No GitHub token is saved in this bot\'s Credentials vault. Call vault.requestCredential with kind="api_key", label="GitHub Token", allowedDomains=["api.github.com","github.com"], authScheme="bearer" to ask the user to add one securely.'

const MISSING_MESSAGE =
  'No GitHub API token found in this bot\'s Credentials vault. Use vault.requestCredential (kind="api_key", allowedDomains=["api.github.com","github.com"], authScheme="bearer") to ask the user to save one.'

export type MarketPublishToolDeps = {
  getDataRoot: () => string
  /** Host run-context resolver; overridable so selfchecks can prove isolation. */
  getActiveBotId: () => string
  /** fetch/apiBase injection, plumbed to the GitHub client for offline tests. */
  fetch?: typeof fetch
  apiBaseUrl?: string
}

function buildPrepareDef(deps: MarketPublishToolDeps): ToolDef {
  return {
    name: MARKET_PREPARE_TOOL,
    description:
      "Stage a local skill, plugin, or bot for Community Market publishing and return a privacy/safety preview + package hash plus this bot's saved GitHub credentials. Read-only: does not upload anything to GitHub. Review blocked findings with the user before calling market.publish.",
    schema: PreparePublishSchema,
    fn: async (rawArgs: unknown): Promise<Observation> => {
      const args = rawArgs as z.infer<typeof PreparePublishSchema>
      const dataRoot = String(deps.getDataRoot() ?? '')
      if (!dataRoot) return fail('dataRoot is not configured')
      let staged: ReturnType<typeof stageAndScanForPublish> | null = null
      try {
        const activeBotId = deps.getActiveBotId()
        if (!activeBotId) return fail('No active bot context for market publishing')
        staged = stageAndScanForPublish(dataRoot, {
          kind: args.kind,
          slug: args.slug,
          ...(args.repoName ? { repoName: args.repoName } : {}),
          ...(args.description ? { description: args.description } : {}),
          ...(args.license && args.license !== 'none' ? { license: args.license } : {}),
          ...(args.generateReadme !== undefined ? { generateReadme: args.generateReadme } : {}),
        })
        // Metadata only, and only for THIS bot: no token is ever decrypted here.
        let credentials: ReturnType<typeof listMarketGitHubCredentials>['credentials']
        try {
          credentials = listMarketGitHubCredentials(dataRoot, { botId: activeBotId }).credentials
        } catch {
          credentials = []
        }
        return {
          ok: true,
          value: {
            botId: activeBotId,
            hasGitHubCredential: credentials.length > 0,
            githubCredentials: credentials,
            ...(credentials.length === 0 ? { setupHint: SETUP_HINT } : {}),
            preview: staged.preview,
          },
        }
      } catch (err) {
        return errorObservation(err)
      } finally {
        staged?.cleanup()
      }
    },
  }
}

function buildPublishDef(deps: MarketPublishToolDeps): ToolDef {
  return {
    name: MARKET_PUBLISH_TOOL,
    description:
      'Publish a local skill, plugin, or bot to a public GitHub repository tagged for the Community Market. Requires a non-skippable one-time human approval and a matching expectedPackageHash from market.prepare_publish. Uses a GitHub token from the active bot\'s Credentials vault only.',
    schema: PublishSchema,
    fn: async (rawArgs: unknown): Promise<Observation> => {
      const args = rawArgs as z.infer<typeof PublishSchema>
      const dataRoot = String(deps.getDataRoot() ?? '')
      if (!dataRoot) return fail('dataRoot is not configured')
      try {
        const activeBotId = deps.getActiveBotId()
        if (!activeBotId) return fail('No active bot context for market publishing')

        let credentialId = args.credentialId
        if (!credentialId) {
          const { credentials } = listMarketGitHubCredentials(dataRoot, { botId: activeBotId })
          if (credentials.length === 0) {
            return fail(MISSING_MESSAGE, 'E_MARKET_GITHUB_CREDENTIAL_MISSING')
          }
          if (credentials.length > 1) {
            const listing = credentials
              .map((c) => `${c.credentialId} (label: ${c.label}, bot: ${c.botName})`)
              .join('; ')
            return fail(
              `This bot has ${credentials.length} GitHub credentials saved. Pass credentialId to choose one: ${listing}`,
              'E_MARKET_GITHUB_CREDENTIAL_AMBIGUOUS',
            )
          }
          credentialId = credentials[0]!.credentialId
        }

        // Never forward a caller-supplied botId: (activeBotId, credentialId) is
        // the only pair, so a foreign credential id fails closed in the vault.
        const result = await publishToGitHub(
          dataRoot,
          {
            botId: activeBotId,
            credentialId,
            kind: args.kind,
            slug: args.slug,
            repoName: args.repoName,
            ...(args.description ? { description: args.description } : {}),
            ...(args.license ? { license: args.license } : {}),
            ...(args.commitMessage ? { commitMessage: args.commitMessage } : {}),
            ...(args.generateReadme !== undefined ? { generateReadme: args.generateReadme } : {}),
            confirmHash: args.expectedPackageHash,
            confirmed: true,
          },
          {
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.apiBaseUrl ? { apiBaseUrl: deps.apiBaseUrl } : {}),
          },
        )
        return { ok: true, value: result }
      } catch (err) {
        return errorObservation(err)
      }
    },
  }
}

/**
 * Build both tool defs. Exported so a selfcheck can exercise per-bot isolation
 * with a deterministic active-bot resolver instead of a live agent session.
 */
export function buildMarketPublishTools(
  getDataRoot: () => string,
  deps: Partial<Omit<MarketPublishToolDeps, 'getDataRoot'>> = {},
): ToolDef[] {
  const resolved: MarketPublishToolDeps = {
    getDataRoot,
    getActiveBotId: deps.getActiveBotId ?? resolveActiveVaultBotId,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.apiBaseUrl ? { apiBaseUrl: deps.apiBaseUrl } : {}),
  }
  return [buildPrepareDef(resolved), buildPublishDef(resolved)]
}

/** Idempotent host-tool registration; tools resolve the live data root on each call. */
export function registerMarketPublishTools(
  getDataRoot: () => string,
  opts: { getActiveBotId?: () => string } = {},
): void {
  const defs = buildMarketPublishTools(getDataRoot, opts)
  for (const def of defs) {
    if (!getTool(def.name)) register(def)
  }
}
