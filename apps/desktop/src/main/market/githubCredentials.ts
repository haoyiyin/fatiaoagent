/**
 * GitHub publishing credentials, sourced from Fatiao's per-bot encrypted vault.
 *
 * Community Market publishing used to own a standalone GitHub OAuth Device Flow
 * plus its own sealed token file under `agent/`. That is gone: a GitHub token is
 * now just an ordinary `api_key` credential with `authScheme: 'bearer'` limited
 * to the GitHub hosts, stored per bot by `bots/credentials/store.ts`. This module
 * is the bridge between that vault and the GitHub API, and it is pure Node (no
 * `electron`) so `githubCredentials.selfcheck.mjs` can drive every branch
 * offline.
 *
 * Invariants:
 *   * listing NEVER decrypts — metadata only, so no token can reach a renderer;
 *   * one bot's vault can never satisfy another bot's credential id;
 *   * every message that could echo a token passes through `redactSecrets`.
 */
import { MarketError } from './installer'
import { listBotCredentials, resolveBotCredentialForUse } from '../bots/credentials/store'
import { matchDomainUrl } from '../bots/credentials/domainMatch'
import { redactSecrets } from '../bots/credentials/redact'
import type { BotApiKeyMetadata, BotCredentialMetadata } from '../bots/credentials/types'
import { assertSafeBotId } from '../bots/types'
import { getBot, listBots } from '../bots/store'
import type {
  MarketGitHubBotSummary,
  MarketGitHubCredentialChoice,
  MarketGitHubCredentialsResponse,
  MarketGitHubVerifyResult,
} from './types'

export const GITHUB_API_BASE_URL = 'https://api.github.com'
export const GITHUB_TOKEN_DOMAINS = ['api.github.com', 'github.com'] as const

/** GitHub hosts a publish credential must be allowed to reach. */
const GITHUB_PROBE_URLS = ['https://api.github.com/user', 'https://github.com'] as const
const GITHUB_API_VERSION = '2022-11-28'
const FETCH_TIMEOUT_MS = 20_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * True only for an `api_key` credential that is a bearer token scoped to a
 * GitHub host. `login` credentials, other auth schemes, empty allowlists and
 * lookalike hosts (`evil-github.com`, `github.com.evil.com`) are all rejected.
 */
export function isGitHubPublishCredential(
  meta: BotCredentialMetadata,
): meta is BotApiKeyMetadata {
  if (!isRecord(meta)) return false
  if (meta.kind !== 'api_key') return false
  if (meta.authScheme !== 'bearer') return false
  const domains = Array.isArray(meta.allowedDomains) ? meta.allowedDomains : []
  if (domains.length === 0) return false
  return GITHUB_PROBE_URLS.some((url) => {
    try {
      return matchDomainUrl(url, domains).ok
    } catch {
      return false
    }
  })
}

function compareCredentials(
  a: MarketGitHubCredentialChoice,
  b: MarketGitHubCredentialChoice,
): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  if (a.label !== b.label) return a.label < b.label ? -1 : 1
  return a.credentialId < b.credentialId ? -1 : a.credentialId > b.credentialId ? 1 : 0
}

function toChoice(
  bot: MarketGitHubBotSummary,
  meta: BotApiKeyMetadata,
): MarketGitHubCredentialChoice {
  return {
    botId: bot.id,
    botName: bot.name,
    credentialId: meta.id,
    label: meta.label,
    allowedDomains: [...meta.allowedDomains],
    authScheme: 'bearer',
    updatedAt: meta.updatedAt,
  }
}

/**
 * List GitHub publishing credentials (metadata only) for every bot, or for one
 * explicitly scoped bot. A corrupt/unreadable vault is skipped for that bot only
 * so one broken file cannot hide every other bot's credentials.
 */
export function listMarketGitHubCredentials(
  dataRoot: string,
  opts: { botId?: string } = {},
): MarketGitHubCredentialsResponse {
  const rawScope = typeof opts?.botId === 'string' ? opts.botId : ''
  let scopedBotId: string | undefined
  if (rawScope.trim()) {
    try {
      scopedBotId = assertSafeBotId(rawScope)
    } catch (err) {
      throw new MarketError(
        'E_MARKET_GITHUB_CREDENTIAL_INVALID',
        `Invalid bot id: ${errorText(err)}`,
      )
    }
  }

  const allBots: MarketGitHubBotSummary[] = listBots(dataRoot).map((bot) => ({
    id: bot.id,
    name: bot.name,
  }))
  const bots = scopedBotId ? allBots.filter((bot) => bot.id === scopedBotId) : allBots

  const credentials: MarketGitHubCredentialChoice[] = []
  for (const bot of bots) {
    let entries: BotCredentialMetadata[]
    try {
      entries = listBotCredentials(dataRoot, bot.id)
    } catch {
      // A corrupt vault for one bot must not hide every other bot's credentials.
      continue
    }
    for (const meta of entries) {
      if (isGitHubPublishCredential(meta)) credentials.push(toChoice(bot, meta))
    }
  }
  credentials.sort(compareCredentials)

  return { bots, credentials }
}

/**
 * Decrypt one bot's GitHub token for a trusted host caller.
 *
 * Fail-closed: an unsafe bot id, a missing bot, a missing credential, the wrong
 * kind/auth scheme/domains, or an empty secret all throw a `MarketError` whose
 * text never contains the token — and a credential id from another bot simply
 * does not resolve here.
 */
export function resolveBotGitHubToken(
  dataRoot: string,
  botId: string,
  credentialId: string,
): { botId: string; credentialId: string; label: string; token: string } {
  let safeBotId: string
  try {
    safeBotId = assertSafeBotId(typeof botId === 'string' ? botId : '')
  } catch (err) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_INVALID',
      `Invalid bot id: ${errorText(err)}`,
    )
  }

  let bot: { id: string; name: string } | undefined
  try {
    bot = getBot(dataRoot, safeBotId)
  } catch (err) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_INVALID',
      `Unable to read the bot registry: ${errorText(err)}`,
    )
  }
  if (!bot) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
      `Bot "${safeBotId}" does not exist, so it has no GitHub credential.`,
    )
  }

  const id = typeof credentialId === 'string' ? credentialId.trim() : ''
  if (!id) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
      'No GitHub credential id was given.',
    )
  }

  const resolved = resolveBotCredentialForUse(dataRoot, safeBotId, id)
  if (!resolved.ok) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND',
      `GitHub credential ${id} was not found in bot "${safeBotId}"'s Credentials vault.`,
    )
  }
  const credential = resolved.credential
  if (credential.meta.kind !== 'api_key' || !('apiKey' in credential)) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_INVALID',
      `Credential ${id} is not an API key credential and cannot be used for GitHub publishing.`,
    )
  }
  if (!isGitHubPublishCredential(credential.meta)) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_INVALID',
      `Credential ${id} is not a bearer token scoped to ${GITHUB_TOKEN_DOMAINS.join(' / ')}.`,
    )
  }
  const token = credential.apiKey.trim()
  if (!token) {
    throw new MarketError(
      'E_MARKET_GITHUB_CREDENTIAL_INVALID',
      `Credential ${id} has an empty secret and cannot be used for GitHub publishing.`,
    )
  }

  return {
    botId: safeBotId,
    credentialId: credential.meta.id,
    label: credential.meta.label,
    token,
  }
}

function readHeader(res: Response, name: string): string {
  const headers = (res as { headers?: unknown }).headers
  if (!headers) return ''
  if (typeof (headers as { get?: unknown }).get === 'function') {
    try {
      return String((headers as { get: (k: string) => unknown }).get(name) ?? '')
    } catch {
      return ''
    }
  }
  if (isRecord(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name.toLowerCase()) return String(value ?? '')
    }
  }
  return ''
}

async function readBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    if (typeof res.text === 'function') {
      const text = await res.text()
      if (!text) return null
      const parsed = JSON.parse(text) as unknown
      return isRecord(parsed) ? parsed : null
    }
    if (typeof res.json === 'function') {
      const parsed = (await res.json()) as unknown
      return isRecord(parsed) ? parsed : null
    }
  } catch {
    return null
  }
  return null
}

/** Parse `x-oauth-scopes` into a trimmed, non-empty, de-duplicated list. */
export function parseOAuthScopes(raw: string): string[] {
  const out: string[] = []
  for (const part of String(raw ?? '').split(',')) {
    const scope = part.trim()
    if (scope && !out.includes(scope)) out.push(scope)
  }
  return out
}

/**
 * Resolve the authenticated GitHub account for a token. Every failure mode is a
 * `MarketError('E_MARKET_GITHUB_AUTH_FAILED')` with the token redacted out of the
 * message, so a network library that echoes a request URL/header cannot leak it.
 */
export async function fetchGitHubViewer(
  token: string,
  opts: { fetch?: typeof fetch; apiBaseUrl?: string } = {},
): Promise<{ login: string; name?: string; avatarUrl?: string; scopes: string[] }> {
  const secrets = typeof token === 'string' && token ? [token] : []
  const fail = (message: string): never => {
    throw new MarketError('E_MARKET_GITHUB_AUTH_FAILED', redactSecrets(message, secrets))
  }
  const bearer = typeof token === 'string' ? token.trim() : ''
  if (!bearer) fail('GitHub credential verification failed: the token is empty.')

  const fetchImpl = opts.fetch ?? fetch
  if (typeof fetchImpl !== 'function') {
    fail('GitHub credential verification failed: no fetch implementation is available.')
  }
  const apiBase = (opts.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  timer.unref?.()
  let res: Response
  try {
    res = await fetchImpl(`${apiBase}/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'fatiao-agent',
      },
      signal: controller.signal,
    })
  } catch (err) {
    return fail(`GitHub user lookup failed: ${errorText(err)}`)
  } finally {
    clearTimeout(timer)
  }

  if (res.status === 401 || res.status === 403) {
    return fail(
      `GitHub rejected the token (HTTP ${res.status}). Save a valid token with the "repo" scope in this bot's Credentials vault.`,
    )
  }
  if (!res.ok) {
    return fail(`GitHub user lookup failed: HTTP ${res.status}`)
  }

  const body = await readBody(res)
  const login = typeof body?.['login'] === 'string' ? body['login'].trim() : ''
  if (!login) {
    return fail('GitHub user lookup returned no login; the token may be invalid.')
  }
  const name = typeof body?.['name'] === 'string' && body['name'].trim() ? body['name'].trim() : undefined
  const avatarUrl =
    typeof body?.['avatar_url'] === 'string' && body['avatar_url'].trim()
      ? body['avatar_url'].trim()
      : undefined

  return {
    login,
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    scopes: parseOAuthScopes(readHeader(res, 'x-oauth-scopes')),
  }
}

/**
 * Verify one bot credential end to end (decrypt → `GET /user`) without ever
 * returning the token. A bad credential reports `valid: false` with a clear,
 * redacted message instead of throwing so the settings UI can show it inline.
 */
export async function verifyBotGitHubCredential(
  dataRoot: string,
  botId: string,
  credentialId: string,
  opts: { fetch?: typeof fetch; apiBaseUrl?: string } = {},
): Promise<MarketGitHubVerifyResult> {
  let token = ''
  try {
    const resolved = resolveBotGitHubToken(dataRoot, botId, credentialId)
    token = resolved.token
    const viewer = await fetchGitHubViewer(token, opts)
    return {
      valid: true,
      login: viewer.login,
      ...(viewer.name ? { name: viewer.name } : {}),
      ...(viewer.avatarUrl ? { avatarUrl: viewer.avatarUrl } : {}),
      scopes: viewer.scopes,
    }
  } catch (err) {
    return {
      valid: false,
      message: redactSecrets(errorText(err), token ? [token] : []),
    }
  }
}
