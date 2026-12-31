/**
 * Gate for the model-sharing master switch.
 *
 * Sharing can only be enabled when the real OAuth provider list
 * (`modelAuthListOAuthProviders`) was read completely and contains at least one
 * sharing-eligible third-party provider with `signedIn === true` and status
 * `connected` (or omitted per the platform contract). Explicit negative/expired
 * states stay blocked, and "FatiaoAI is signed in" or a cached quota snapshot is
 * never evidence.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/sharingMasterGate.selfcheck.mjs
 */
import { isSharingEligibleProvider } from './quotaRingModel'

export interface ThirdPartyOAuthProviderLike {
  providerId?: string
  id?: string
  signedIn?: boolean
  status?: string
}

/**
 * Extract a complete provider list from `modelAuth:listOAuthProviders`.
 *
 * Fails closed on a failed/throwaway response and on a payload without the
 * providers array (or with malformed entries): an incomplete read must never
 * be mistaken for "ready enough" to enable sharing.
 */
export function extractCompleteProviderList<T extends ThirdPartyOAuthProviderLike = ThirdPartyOAuthProviderLike>(
  response: unknown,
): T[] | null {
  if (!response || typeof response !== 'object') return null
  const outer = response as {
    ok?: unknown
    value?: { providers?: unknown }
    providers?: unknown
  }
  if (outer.ok === false) return null
  const raw = outer.value?.providers ?? outer.providers
  if (!Array.isArray(raw)) return null
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null
    const provider = entry as ThirdPartyOAuthProviderLike
    const providerId = provider.providerId ?? provider.id
    if (typeof providerId !== 'string' || providerId.trim() === '') return null
    if (typeof provider.signedIn !== 'boolean') return null
    if (provider.status !== undefined && typeof provider.status !== 'string') return null
  }
  return raw as T[]
}

/**
 * True when a signed-in, sharing-eligible third-party OAuth account exists.
 *
 * The platform contract is `signedIn === true` with `status === 'connected'`
 * (or omitted on legacy snapshots). An explicit negative/expired state always
 * wins over the older OR-based check, so `signedIn:false + connected` and
 * `signedIn:true + signed_out` both stay blocked.
 */
export function hasEligibleConnectedThirdPartyProvider(
  providers: readonly ThirdPartyOAuthProviderLike[] | null | undefined,
): boolean {
  if (!Array.isArray(providers)) return false
  return providers.some((provider) => {
    if (!provider || typeof provider !== 'object') return false
    const providerId = provider.providerId ?? provider.id ?? ''
    if (!providerId || !isSharingEligibleProvider(providerId)) return false
    if (provider.signedIn !== true) return false
    return provider.status === undefined || provider.status === 'connected'
  })
}
