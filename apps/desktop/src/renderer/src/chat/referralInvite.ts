import { buildFatiaoWebUrl } from '../layout/quotaRingModel'
import { getFatiaoAdsApi } from './freeModelAdsModel'

export interface OpenReferralInviteOptions {
  locale: string
}

const REFERRAL_TARGET = '_blank'
const REFERRAL_FEATURES = 'noopener,noreferrer'

/**
 * The one "invite a friend" destination: the static Fatiao AI console referrals
 * page for the current locale. Deliberately independent of the server-issued
 * `status.referral.inviteUrl`, which can be missing or not generated yet.
 */
export function buildReferralInviteUrl(locale: string): string {
  return buildFatiaoWebUrl('/console', locale, { query: { tab: 'referrals' } })
}

/**
 * Open the referrals console once per click. The native external-link API wins;
 * only when this environment has no such method do we open the fixed HTTPS page
 * in a `noopener,noreferrer` window ourselves. A native open that rejects is
 * swallowed, never re-routed, so the user never gets two pages.
 */
export function openReferralInvite({ locale }: OpenReferralInviteOptions): void {
  const url = buildReferralInviteUrl(locale)
  const native = getFatiaoAdsApi().modelAuthOAuthOpenExternal
  if (typeof native === 'function') {
    try {
      void Promise.resolve(native(url)).catch(() => {
        /* a rejected native open must not break the quota surface */
      })
    } catch {
      /* a synchronously throwing bridge must not break the quota surface */
    }
    return
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') return
  try {
    window.open(url, REFERRAL_TARGET, REFERRAL_FEATURES)
  } catch {
    /* popup blocked / no window: nothing else to do */
  }
}
