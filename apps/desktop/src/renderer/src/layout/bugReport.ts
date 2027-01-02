import { normalizeLocale, t } from '../i18n/i18n'

export const BUG_REPORT_REPO = 'haoyiyin/fatiaoagent'
export const BUG_REPORT_BASE_URL = `https://github.com/${BUG_REPORT_REPO}/issues/new`
export const BUG_REPORT_LABEL = 'bug'

export interface OpenBugReportOptions {
  locale: string
}

/**
 * Localized issue body template. Only static, user-translated prompts are placed
 * in the URL — never logs, chats, session ids, paths, errors, or account data.
 */
export function buildBugReportBody(locale: string): string {
  const normalized = normalizeLocale(locale)
  return [
    `### ${t(normalized, 'bugReport.template.stepsHeading')}`,
    `<!-- ${t(normalized, 'bugReport.template.stepsHint')} -->`,
    '1. ',
    '2. ',
    '',
    `### ${t(normalized, 'bugReport.template.expectedHeading')}`,
    `<!-- ${t(normalized, 'bugReport.template.expectedHint')} -->`,
    '',
    `### ${t(normalized, 'bugReport.template.actualHeading')}`,
    `<!-- ${t(normalized, 'bugReport.template.actualHint')} -->`,
  ].join('\n')
}

export function buildBugReportUrl(locale: string): string {
  return `${BUG_REPORT_BASE_URL}?labels=${encodeURIComponent(BUG_REPORT_LABEL)}&body=${encodeURIComponent(buildBugReportBody(locale))}`
}

/**
 * Open the GitHub new-issue page once per click. Prefer the Electron bridge's
 * external-link API (binding `this` to `window.api`); only when no such method
 * exists does the browser fall back to `window.open`. A native call that
 * rejects or throws is swallowed and NEVER re-routed, so one click never opens
 * two pages.
 */
export function openBugReport({ locale }: OpenBugReportOptions): void {
  const url = buildBugReportUrl(locale)
  const api = typeof window === 'undefined' ? undefined : window.api
  const native = api?.modelAuthOAuthOpenExternal
  if (typeof native === 'function') {
    try {
      void Promise.resolve(native.call(api, url)).catch(() => {
        /* rejected native open is swallowed, never re-routed */
      })
    } catch {
      /* synchronously throwing bridge is swallowed */
    }
    return
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      /* popup blocked / no window: nothing else to do */
    }
  }
}
