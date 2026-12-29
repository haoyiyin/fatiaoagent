/**
 * Per-login ChatGPT controls persisted in OAuthStoredCredential.extra.
 * Electron-free so both quota reads and future settings wiring can share it.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Credential } from '@earendil-works/pi-ai'
import type { FatiaoCredentialStore, OAuthStoredCredential } from '../types'

export type ChatgptPreferences = {
  binding: string
  autoReset: boolean
}

export type ChatgptResetWindow = 'primary' | 'secondary'

export type ChatgptResetAttemptInput = {
  access: string
  accountId: string
  binding: string
  window: ChatgptResetWindow
  resetAt: number
}

const PROVIDER_ID = 'chatgpt-api'
const CONTROLS_KEY = 'chatgptControls'
const SET_ERROR_MESSAGE = 'ChatGPT preference update failed'

type ParsedControls = {
  raw: Record<string, unknown>
  binding: string
  autoReset: boolean
  accountKey: string | undefined
  attempts: Record<string, true>
}

function isOAuthCredential(cred: Credential | undefined): cred is Credential & OAuthStoredCredential {
  return !!cred && cred.type === 'oauth' && typeof (cred as OAuthStoredCredential).access === 'string'
}

export function getChatgptAccountId(cred: OAuthStoredCredential): string | undefined {
  const direct = cred.extra?.accountId
  if (typeof direct === 'string' && direct) return direct
  for (const token of [cred.access, cred.idToken]) {
    if (typeof token !== 'string' || token.split('.').length !== 3) continue
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>
      const auth = payload['https://api.openai.com/auth']
      if (auth && typeof auth === 'object') {
        const id = (auth as Record<string, unknown>).chatgpt_account_id
        if (typeof id === 'string' && id) return id
      }
    } catch { /* ignore malformed token */ }
  }
  return undefined
}

function credentialAccountKey(cred: OAuthStoredCredential): string {
  const account = getChatgptAccountId(cred)
    ?? (typeof cred.subject === 'string' && cred.subject ? cred.subject : undefined)
    ?? (typeof cred.email === 'string' && cred.email ? cred.email : '')
  return createHash('sha256').update(`fatiao-chatgpt-account\0${account}`).digest('hex')
}

function parseControls(cred: OAuthStoredCredential): ParsedControls | undefined {
  const extra = cred.extra
  if (!extra || typeof extra !== 'object') return undefined
  const rawValue = (extra as Record<string, unknown>)[CONTROLS_KEY]
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return undefined
  const raw = { ...(rawValue as Record<string, unknown>) }
  if (typeof raw.binding !== 'string' || !raw.binding) return undefined
  const attempts: Record<string, true> = {}
  const attemptsRaw = raw.resetAttempts
  if (attemptsRaw && typeof attemptsRaw === 'object' && !Array.isArray(attemptsRaw)) {
    for (const [key, value] of Object.entries(attemptsRaw as Record<string, unknown>)) {
      if (value === true) attempts[key] = true
    }
  }
  return {
    raw,
    binding: raw.binding,
    autoReset: raw.autoReset === true,
    accountKey: typeof raw.accountKey === 'string' ? raw.accountKey : undefined,
    attempts,
  }
}

function validControls(cred: OAuthStoredCredential): ParsedControls | undefined {
  const parsed = parseControls(cred)
  if (!parsed) return undefined
  if (parsed.accountKey !== credentialAccountKey(cred)) return undefined
  return parsed
}

function withControls(cred: OAuthStoredCredential, controls: Record<string, unknown>): OAuthStoredCredential {
  const extra = cred.extra && typeof cred.extra === 'object' ? cred.extra : {}
  return {
    ...cred,
    extra: {
      ...extra,
      [CONTROLS_KEY]: controls,
    },
  }
}

export async function readChatgptPreferences(store: FatiaoCredentialStore): Promise<ChatgptPreferences | undefined> {
  const current = await store.read(PROVIDER_ID)
  if (!isOAuthCredential(current)) return undefined
  const existing = validControls(current)
  if (existing) {
    return { binding: existing.binding, autoReset: existing.autoReset }
  }

  let result: ChatgptPreferences | undefined
  const updated = await store.modify(PROVIDER_ID, async (latest) => {
    if (!isOAuthCredential(latest)) return latest
    const now = validControls(latest)
    if (now) {
      result = { binding: now.binding, autoReset: now.autoReset }
      return latest as unknown as Credential
    }
    const binding = randomUUID()
    const controls = {
      binding,
      autoReset: false,
      accountKey: credentialAccountKey(latest),
      resetAttempts: {},
    }
    result = { binding, autoReset: false }
    return withControls(latest, controls) as unknown as Credential
  })
  if (!isOAuthCredential(updated) || !result) return undefined
  return result
}

export async function setChatgptPreference(
  store: FatiaoCredentialStore,
  binding: string,
  field: 'autoReset',
  enabled: boolean,
): Promise<ChatgptPreferences> {
  try {
    if (field !== 'autoReset' || typeof enabled !== 'boolean' || typeof binding !== 'string' || !binding) {
      throw new Error()
    }
    const existing = await store.read(PROVIDER_ID)
    if (!isOAuthCredential(existing)) throw new Error()
    const existingControls = validControls(existing)
    if (!existingControls || existingControls.binding !== binding) throw new Error()
    let result: ChatgptPreferences | undefined
    let matched = false
    const updated = await store.modify(PROVIDER_ID, async (latest) => {
      if (!isOAuthCredential(latest)) throw new Error()
      const controls = validControls(latest)
      if (!controls || controls.binding !== binding) throw new Error()
      const nextRaw = {
        ...controls.raw,
        binding: controls.binding,
        autoReset: enabled,
        accountKey: credentialAccountKey(latest),
      }
      result = { binding: controls.binding, autoReset: enabled }
      matched = true
      return withControls(latest, nextRaw) as unknown as Credential
    })
    if (!matched || !result || !isOAuthCredential(updated)) throw new Error()
    return result
  } catch {
    throw new Error(SET_ERROR_MESSAGE)
  }
}

export function chatgptResetIdempotencyKey(accountId: string, resetAt: number): string {
  const digest = createHash('sha256')
    .update(`fatiao-chatgpt-weekly-reset\0${accountId}\0${resetAt}`)
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function chatgptResetAttemptMarker(input: ChatgptResetAttemptInput): string {
  return createHash('sha256')
    .update(`fatiao-chatgpt-reset-attempt\0${input.binding}\0${input.accountId}\0${input.window}\0${input.resetAt}`)
    .digest('hex')
}

export async function reserveChatgptResetAttempt(
  store: FatiaoCredentialStore,
  input: ChatgptResetAttemptInput,
): Promise<OAuthStoredCredential | undefined> {
  if (!input.access || !input.accountId || !input.binding) return undefined
  const marker = chatgptResetAttemptMarker(input)
  let reserved: OAuthStoredCredential | undefined
  try {
    await store.modify(PROVIDER_ID, async (latest) => {
      if (!isOAuthCredential(latest)) throw new Error()
      if (latest.access !== input.access) throw new Error()
      if (getChatgptAccountId(latest) !== input.accountId) throw new Error()
      const controls = validControls(latest)
      if (!controls || controls.binding !== input.binding || controls.autoReset !== true) throw new Error()
      if (controls.attempts[marker] === true) throw new Error()
      const nextRaw = {
        ...controls.raw,
        binding: controls.binding,
        autoReset: true,
        accountKey: credentialAccountKey(latest),
        resetAttempts: { ...controls.attempts, [marker]: true },
      }
      const next = withControls(latest, nextRaw)
      reserved = next
      return next as unknown as Credential
    })
  } catch {
    return undefined
  }
  return reserved
}

export async function verifyChatgptResetAttemptCurrent(
  store: FatiaoCredentialStore,
  input: ChatgptResetAttemptInput,
): Promise<boolean> {
  if (!input.access || !input.accountId || !input.binding) return false
  const marker = chatgptResetAttemptMarker(input)
  try {
    const latest = await store.read(PROVIDER_ID)
    if (!isOAuthCredential(latest)) return false
    if (latest.access !== input.access) return false
    if (getChatgptAccountId(latest) !== input.accountId) return false
    const controls = validControls(latest)
    if (!controls || controls.binding !== input.binding || controls.autoReset !== true) return false
    return controls.attempts[marker] === true
  } catch {
    return false
  }
}
