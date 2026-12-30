/**
 * Host tools for Bot-assisted Community Market publishing (Route A).
 *
 * `market.prepare_publish` only stages locally and returns a preview + hash.
 * `market.publish` is hard-gated by a mandatory one-time human approval in
 * `agent/toolApproval.ts` (never auto-approved, never bypassable by skip mode)
 * and re-runs the sanitizer + hash check before anything reaches GitHub.
 */
import { z } from 'zod'
import { getTool, register } from '../tools/registry'
import type { Observation, ToolDef } from '../tools/types'
import { getGitHubAuthStatus } from './githubAuth'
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
    .describe('Target public GitHub repository name under the connected account.'),
  description: z.string().max(350).optional().describe('Optional public description.'),
  license: LicenseSchema.optional().describe('Optional license file to generate when missing.'),
  commitMessage: z.string().max(200).optional().describe('Optional git commit message.'),
  generateReadme: z.boolean().optional().describe('Generate README.md when absent.'),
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

function buildPrepareDef(getDataRoot: () => string): ToolDef {
  return {
    name: MARKET_PREPARE_TOOL,
    description:
      'Stage a local skill, plugin, or bot for Community Market publishing and return a privacy/safety preview + package hash. Read-only: does not upload anything to GitHub. Review blocked findings with the user before calling market.publish.',
    schema: PreparePublishSchema,
    fn: async (rawArgs: unknown): Promise<Observation> => {
      const args = rawArgs as z.infer<typeof PreparePublishSchema>
      const dataRoot = String(getDataRoot() ?? '')
      if (!dataRoot) return { ok: false, message: 'dataRoot is not configured' }
      let staged: ReturnType<typeof stageAndScanForPublish> | null = null
      try {
        staged = stageAndScanForPublish(dataRoot, {
          kind: args.kind,
          slug: args.slug,
          ...(args.repoName ? { repoName: args.repoName } : {}),
          ...(args.description ? { description: args.description } : {}),
          ...(args.license && args.license !== 'none' ? { license: args.license } : {}),
          ...(args.generateReadme !== undefined ? { generateReadme: args.generateReadme } : {}),
        })
        const auth = getGitHubAuthStatus(dataRoot)
        return { ok: true, value: { auth, preview: staged.preview } }
      } catch (err) {
        return errorObservation(err)
      } finally {
        staged?.cleanup()
      }
    },
  }
}

function buildPublishDef(getDataRoot: () => string): ToolDef {
  return {
    name: MARKET_PUBLISH_TOOL,
    description:
      'Publish a local skill, plugin, or bot to a public GitHub repository tagged for the Community Market. Requires a non-skippable one-time human approval and a matching expectedPackageHash from market.prepare_publish.',
    schema: PublishSchema,
    fn: async (rawArgs: unknown): Promise<Observation> => {
      const args = rawArgs as z.infer<typeof PublishSchema>
      const dataRoot = String(getDataRoot() ?? '')
      if (!dataRoot) return { ok: false, message: 'dataRoot is not configured' }
      try {
        const auth = getGitHubAuthStatus(dataRoot)
        if (!auth.connected || !auth.login) {
          return {
            ok: false,
            message: 'GitHub account is not connected. Connect GitHub before publishing.',
            fatiaoCode: 'E_MARKET_GITHUB_NOT_CONNECTED',
          }
        }
        const result = await publishToGitHub(dataRoot, {
          kind: args.kind,
          slug: args.slug,
          repoName: args.repoName,
          ...(args.description ? { description: args.description } : {}),
          ...(args.license ? { license: args.license } : {}),
          ...(args.commitMessage ? { commitMessage: args.commitMessage } : {}),
          ...(args.generateReadme !== undefined ? { generateReadme: args.generateReadme } : {}),
          confirmHash: args.expectedPackageHash,
          confirmed: true,
        })
        return { ok: true, value: result }
      } catch (err) {
        return errorObservation(err)
      }
    },
  }
}

/** Idempotent host-tool registration; tools resolve the live data root on each call. */
export function registerMarketPublishTools(getDataRoot: () => string): void {
  if (!getTool(MARKET_PREPARE_TOOL)) register(buildPrepareDef(getDataRoot))
  if (!getTool(MARKET_PUBLISH_TOOL)) register(buildPublishDef(getDataRoot))
}
