import { buildFatiaoWebUrl } from '../layout/quotaRingModel'
import { getFatiaoAdsApi } from './freeModelAdsModel'

/** Opens an external URL through the native bridge (or a real browser tab). */
export type ReferralExternalOpener = (url: string) => unknown

type WindowOpener = (url: string, target: string, features: string) => unknown

export interface OpenReferralInviteOptions {
  locale: string
  /** Native external-link API from the caller's surface, when it has one. */
  openExternal?: ReferralExternalOpener | null
  /** Seam for tests / hosts without `window.open`; defaults to the real window. */
  openWindow?: WindowOpener | null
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

/** Resolve the host bridge's external opener; absent in plain browser builds. */
export function resolveReferralExternalOpener(): ReferralExternalOpener | null {
  const open = getFatiaoAdsApi().modelAuthOAuthOpenExternal
  return typeof open === 'function' ? open : null
}

function browserOpenWindow(): WindowOpener | null {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null
  return (url, target, features) => window.open(url, target, features)
}

/**
 * Open the referrals console once per click. The native external-link API wins;
 * only when this environment has no such method do we open the fixed HTTPS page
 * in a `noopener,noreferrer` window ourselves. A native open that rejects is
 * swallowed, never re-routed, so the user never gets two pages.
 */
export function openReferralInvite(options: OpenReferralInviteOptions): void {
  const url = buildReferralInviteUrl(options.locale)
  const native = options.openExternal ?? resolveReferralExternalOpener()
  if (native) {
    try {
      void Promise.resolve(native(url)).catch(() => {
        /* a rejected native open must not break the quota surface */
      })
    } catch {
      /* a synchronously throwing bridge must not break the quota surface */
    }
    return
  }
  const openWindow =
    options.openWindow === undefined ? browserOpenWindow() : options.openWindow
  if (typeof openWindow !== 'function') return
  try {
    openWindow(url, REFERRAL_TARGET, REFERRAL_FEATURES)
  } catch {
    /* popup blocked / no window: nothing else to do */
  }
}
