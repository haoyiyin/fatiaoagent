/**
 * GitHub Device Flow OAuth for Community Market publishing (Route A).
 *
 * Electron-free on purpose: `fetch`, endpoints and clock are injectable so
 * `githubAuth.selfcheck.mjs` can drive every branch offline. The access token
 * is sealed with `secretBox` and NEVER returned from status/IPC/tool surfaces.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { MarketError } from './installer'
import { decryptString, encryptString } from '../agent/credentials/secretBox'
import type {
  MarketGitHubAuthStatus,
  MarketGitHubDevicePoll,
  MarketGitHubDeviceStart,
} from './types'

export const DEFAULT_GITHUB_MARKET_CLIENT_ID = ''
export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'
export const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const GITHUB_API_BASE_URL = 'https://api.github.com'

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{8,128}$/
const AUTH_RELATIVE_PATH = join('agent', 'market-github-auth.json')
const FETCH_TIMEOUT_MS = 20_000

export type GitHubAuthFetch = typeof fetch

export type GitHubDeviceFlowOptions = {
  clientId?: string
  fetch?: GitHubAuthFetch
  deviceCodeUrl?: string
  accessTokenUrl?: string
  apiBaseUrl?: string
  now?: () => number
}

export type GitHubDevicePollOptions = GitHubDeviceFlowOptions & {
  deviceCode: string
}

type StoredGitHubAuth = {
  version: 1
  tokenBlob: string
  login?: string
  name?: string
  avatarUrl?: string
  scope?: string
  clientId?: string
  updatedAt: string
}

export function githubAuthFilePath(dataRoot: string): string {
  return join(resolve(dataRoot), AUTH_RELATIVE_PATH)
}

function readStoredAuth(dataRoot: string): StoredGitHubAuth | null {
  try {
    const file = githubAuthFilePath(dataRoot)
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const obj = raw as Record<string, unknown>
    if (obj.version !== 1) return null
    const out: StoredGitHubAuth = {
      version: 1,
      tokenBlob: typeof obj.tokenBlob === 'string' ? obj.tokenBlob : '',
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    }
    if (typeof obj.login === 'string' && obj.login.trim()) out.login = obj.login.trim()
    if (typeof obj.name === 'string' && obj.name.trim()) out.name = obj.name.trim()
    if (typeof obj.avatarUrl === 'string' && obj.avatarUrl.trim()) out.avatarUrl = obj.avatarUrl.trim()
    if (typeof obj.scope === 'string' && obj.scope.trim()) out.scope = obj.scope.trim()
    if (typeof obj.clientId === 'string' && obj.clientId.trim()) out.clientId = obj.clientId.trim()
    return out
  } catch {
    return null
  }
}

let writeCounter = 0

function writeStoredAuth(dataRoot: string, auth: StoredGitHubAuth): void {
  const file = githubAuthFilePath(dataRoot)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${++writeCounter}`
  try {
    writeFileSync(tmp, JSON.stringify(auth, null, 2), { encoding: 'utf-8', mode: 0o600 })
    renameSync(tmp, file)
    try {
      chmodSync(file, 0o600)
    } catch {
      // win32: ACL inherits from the parent dir
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // best effort
    }
    throw err
  }
}

function isValidClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID_RE.test(value)
}

function explicitClientId(dataRoot: string, opt?: string): string | null {
  const fromArg = typeof opt === 'string' ? opt.trim() : ''
  if (fromArg) {
    if (!isValidClientId(fromArg)) {
      throw new MarketError(
        'E_MARKET_GITHUB_CLIENT_ID_MISSING',
        'GitHub OAuth Client ID is invalid (expected 8-128 chars of A-Z a-z 0-9 . _ -)',
      )
    }
    return fromArg
  }
  const fromEnv = String(process.env['FATIAO_GITHUB_MARKET_CLIENT_ID'] ?? '').trim()
  if (fromEnv && isValidClientId(fromEnv)) return fromEnv
  const stored = readStoredAuth(dataRoot)?.clientId?.trim() ?? ''
  if (stored && isValidClientId(stored)) return stored
  if (DEFAULT_GITHUB_MARKET_CLIENT_ID && isValidClientId(DEFAULT_GITHUB_MARKET_CLIENT_ID)) {
    return DEFAULT_GITHUB_MARKET_CLIENT_ID
  }
  return null
}

function resolveClientIdOrThrow(dataRoot: string, opt?: string): string {
  const clientId = explicitClientId(dataRoot, opt)
  if (!clientId) {
    throw new MarketError(
      'E_MARKET_GITHUB_CLIENT_ID_MISSING',
      'GitHub OAuth Client ID is not configured. Provide a public OAuth App Client ID to connect GitHub.',
    )
  }
  return clientId
}

function persistClientIdMetadata(dataRoot: string, clientId: string): void {
  const existing = readStoredAuth(dataRoot)
  if (existing?.clientId === clientId && existing.tokenBlob) return
  const next: StoredGitHubAuth = {
    version: 1,
    tokenBlob: existing?.tokenBlob ?? '',
    ...(existing?.login ? { login: existing.login } : {}),
    ...(existing?.name ? { name: existing.name } : {}),
    ...(existing?.avatarUrl ? { avatarUrl: existing.avatarUrl } : {}),
    ...(existing?.scope ? { scope: existing.scope } : {}),
    clientId,
    updatedAt: new Date().toISOString(),
  }
  writeStoredAuth(dataRoot, next)
}

async function fetchWithTimeout(
  fetchImpl: GitHubAuthFetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function parseJsonBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await res.json()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export async function startGitHubDeviceFlow(
  dataRoot: string,
  opts: GitHubDeviceFlowOptions = {},
): Promise<MarketGitHubDeviceStart> {
  const clientId = resolveClientIdOrThrow(dataRoot, opts.clientId)
  persistClientIdMetadata(dataRoot, clientId)
  const fetchImpl = opts.fetch ?? fetch
  const url = opts.deviceCodeUrl ?? GITHUB_DEVICE_CODE_URL
  const body = new URLSearchParams({
    client_id: clientId,
    scope: 'public_repo',
  }).toString()

  let res: Response
  try {
    res = await fetchWithTimeout(fetchImpl, url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'fatiao-agent',
      },
      body,
    })
  } catch (err) {
    throw new MarketError(
      'E_MARKET_GITHUB_NETWORK',
      `GitHub Device Flow request failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const data = await parseJsonBody(res)
  if (!res.ok || !data || typeof data['device_code'] !== 'string' || typeof data['user_code'] !== 'string') {
    const errCode = typeof data?.['error'] === 'string' ? data['error'] : `HTTP ${res.status}`
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', `GitHub Device Flow start failed: ${errCode}`)
  }
  const expiresIn = Number(data['expires_in'])
  const interval = Number(data['interval'])
  const verificationUri =
    typeof data['verification_uri'] === 'string'
      ? data['verification_uri']
      : typeof data['verification_uri_complete'] === 'string'
        ? data['verification_uri_complete']
        : ''
  if (!verificationUri) {
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', 'GitHub Device Flow response missing verification_uri')
  }
  return {
    deviceCode: data['device_code'],
    userCode: data['user_code'],
    verificationUri,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 900,
    interval: Number.isFinite(interval) && interval > 0 ? interval : 5,
  }
}

export async function pollGitHubDeviceFlow(
  dataRoot: string,
  opts: GitHubDevicePollOptions,
): Promise<MarketGitHubDevicePoll> {
  const deviceCode = typeof opts.deviceCode === 'string' ? opts.deviceCode.trim() : ''
  if (!deviceCode) {
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', 'deviceCode is required')
  }
  const clientId = resolveClientIdOrThrow(dataRoot, opts.clientId)
  const fetchImpl = opts.fetch ?? fetch
  const tokenUrl = opts.accessTokenUrl ?? GITHUB_ACCESS_TOKEN_URL
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: clientId,
    device_code: deviceCode,
  }).toString()

  let res: Response
  try {
    res = await fetchWithTimeout(fetchImpl, tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'fatiao-agent',
      },
      body,
    })
  } catch (err) {
    throw new MarketError(
      'E_MARKET_GITHUB_NETWORK',
      `GitHub Device Flow poll failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const data = await parseJsonBody(res)
  if (!data) {
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', `GitHub Device Flow poll failed: HTTP ${res.status}`)
  }
  const errorCode = typeof data['error'] === 'string' ? data['error'] : ''
  if (errorCode) {
    if (errorCode === 'authorization_pending') return { status: 'pending' }
    if (errorCode === 'slow_down') {
      const interval = Number(data['interval'])
      return {
        status: 'slow_down',
        interval: Number.isFinite(interval) && interval > 0 ? interval : 10,
      }
    }
    if (errorCode === 'expired_token') return { status: 'expired' }
    if (errorCode === 'access_denied') return { status: 'denied' }
    const desc = typeof data['error_description'] === 'string' ? data['error_description'] : ''
    return {
      status: 'denied',
      message: desc ? `${errorCode}: ${desc}` : errorCode,
    }
  }
  if (!res.ok) {
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', `GitHub Device Flow poll failed: HTTP ${res.status}`)
  }
  const accessToken = typeof data['access_token'] === 'string' ? data['access_token'] : ''
  if (!accessToken) {
    throw new MarketError('E_MARKET_GITHUB_DEVICE_FAILED', 'GitHub Device Flow response missing access_token')
  }

  const apiBase = (opts.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '')
  let userRes: Response
  try {
    userRes = await fetchWithTimeout(fetchImpl, `${apiBase}/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'fatiao-agent',
        Accept: 'application/vnd.github+json',
      },
    })
  } catch (err) {
    throw new MarketError(
      'E_MARKET_GITHUB_NETWORK',
      `GitHub user lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const user = await parseJsonBody(userRes)
  if (!userRes.ok || !user || typeof user['login'] !== 'string' || !user['login'].trim()) {
    throw new MarketError('E_MARKET_GITHUB_USER_FAILED', `GitHub user lookup failed: HTTP ${userRes.status}`)
  }

  const login = user['login'].trim()
  const name = typeof user['name'] === 'string' && user['name'].trim() ? user['name'].trim() : undefined
  const avatarUrl =
    typeof user['avatar_url'] === 'string' && user['avatar_url'].trim()
      ? user['avatar_url'].trim()
      : undefined
  const scope =
    typeof data['scope'] === 'string' && data['scope'].trim() ? data['scope'].trim() : 'public_repo'
  const encrypted = encryptString(accessToken)
  if (!encrypted.blob) {
    throw new MarketError('E_MARKET_GITHUB_TOKEN_STORE_FAILED', 'Failed to seal GitHub access token')
  }
  const stored: StoredGitHubAuth = {
    version: 1,
    tokenBlob: encrypted.blob,
    login,
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    scope,
    clientId,
    updatedAt: new Date(opts.now?.() ?? Date.now()).toISOString(),
  }
  writeStoredAuth(dataRoot, stored)

  return {
    status: 'authorized',
    auth: getGitHubAuthStatus(dataRoot),
  }
}

export function getGitHubAuthStatus(dataRoot: string): MarketGitHubAuthStatus {
  const stored = readStoredAuth(dataRoot)
  const clientId = explicitClientId(dataRoot)
  const token =
    stored && stored.tokenBlob ? decryptString(stored.tokenBlob) : undefined
  const connected = Boolean(token)
  const out: MarketGitHubAuthStatus = {
    connected,
    clientIdConfigured: Boolean(clientId),
  }
  if (connected && stored?.login) out.login = stored.login
  if (connected && stored?.name) out.name = stored.name
  if (connected && stored?.avatarUrl) out.avatarUrl = stored.avatarUrl
  if (connected && stored?.scope) out.scope = stored.scope
  if (clientId) out.effectiveClientId = clientId
  return out
}

export function disconnectGitHubAuth(dataRoot: string): void {
  rmSync(githubAuthFilePath(dataRoot), { force: true })
}

export function getGitHubAccessToken(dataRoot: string): string | undefined {
  const stored = readStoredAuth(dataRoot)
  if (!stored?.tokenBlob) return undefined
  const token = decryptString(stored.tokenBlob)
  return token && token.trim() ? token : undefined
}

export function getGitHubStoredLogin(dataRoot: string): string | undefined {
  return readStoredAuth(dataRoot)?.login
}

export function getGitHubStoredClientId(dataRoot: string): string | undefined {
  return readStoredAuth(dataRoot)?.clientId
}
