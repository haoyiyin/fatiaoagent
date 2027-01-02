import { normalizeLocale, t } from '../i18n/i18n'

/**
 * Bug reporting — in-app, login-free, and deliberately dumb about the user.
 *
 * The report is typed into a modal (see `BugReportModal.tsx`) and handed to the
 * main process over `window.api.bugReportSubmit`. This module owns the pure part:
 * the limits, the draft validator, the submission-id mint, the ERROR→copy map and
 * the bridge call. It imports no React and touches no storage, so
 * `bugReport.selfcheck.mjs` can drive it under plain Node.
 *
 * What is INTENTIONALLY absent: logs, session ids, transcript excerpts, file
 * paths, tokens, OS/user information, any network/storage/environment/user-agent
 * read, and any direct redirect to the repository's new-issue web page. The only
 * bytes that leave the machine are the four user-authored fields plus the locale
 * tag.
 */

/** Public repository the report is filed against (displayed, never guessed). */
export const BUG_REPORT_REPO = 'haoyiyin/fatiaoagent'

/** Window event the three entry points dispatch to open the in-app modal. */
export const OPEN_BUG_REPORT_EVENT = 'fatiao:open-bug-report'

/** The ONLY shape a successful receipt may have (number captured for cross-check). */
export const ISSUE_RECEIPT_URL_RE = /^https:\/\/github\.com\/haoyiyin\/fatiaoagent\/issues\/(\d+)$/

/** Length bounds. Mirrored by `maxLength` on each input, so the two cannot drift. */
export const BUG_REPORT_LIMITS = {
  titleMin: 5,
  titleMax: 120,
  stepsMin: 10,
  stepsMax: 2000,
  expectedMin: 5,
  expectedMax: 1000,
  actualMin: 5,
  actualMax: 1000,
} as const

export type BugReportFieldKey = 'title' | 'steps' | 'expected' | 'actual'

/** Per-field bound table, derived from `BUG_REPORT_LIMITS`. */
export const BUG_REPORT_FIELD_LIMITS: Record<BugReportFieldKey, { min: number; max: number }> = {
  title: { min: BUG_REPORT_LIMITS.titleMin, max: BUG_REPORT_LIMITS.titleMax },
  steps: { min: BUG_REPORT_LIMITS.stepsMin, max: BUG_REPORT_LIMITS.stepsMax },
  expected: { min: BUG_REPORT_LIMITS.expectedMin, max: BUG_REPORT_LIMITS.expectedMax },
  actual: { min: BUG_REPORT_LIMITS.actualMin, max: BUG_REPORT_LIMITS.actualMax },
}

export const BUG_REPORT_FIELD_KEYS: readonly BugReportFieldKey[] = ['title', 'steps', 'expected', 'actual']

/** Everything the form collects. Nothing else is ever attached. */
export interface BugReportDraft {
  title: string
  steps: string
  expected: string
  actual: string
}

export type BugReportFieldError = 'required' | 'tooShort' | 'tooLong' | 'singleLine'

export type BugReportErrorCode =
  | 'E_BUG_REPORT_INVALID_INPUT'
  | 'E_BUG_REPORT_CONFIRM_REQUIRED'
  | 'E_BUG_REPORT_RATE_LIMITED'
  | 'E_BUG_REPORT_DUPLICATE'
  | 'E_BUG_REPORT_SENSITIVE_CONTENT'
  | 'E_BUG_REPORT_UNAVAILABLE'
  | 'E_BUG_REPORT_UPSTREAM_ERROR'
  | 'E_BUG_REPORT_NETWORK'
  | 'E_BUG_REPORT_UNTRUSTED_SENDER'

/** Success receipt: the created public issue. */
export interface BugReportReceipt {
  issueNumber: number
  issueUrl: string
  deduplicated: boolean
}

export interface BugReportSubmitInput {
  draft: BugReportDraft
  confirmPublic: boolean
  clientSubmissionId: string
  locale: string
}

export type BugReportSubmitResult =
  | { ok: true; value: BugReportReceipt }
  | { ok: false; code: BugReportErrorCode; message: string; retryAfterSec?: number }

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<BugReportErrorCode>([
  'E_BUG_REPORT_INVALID_INPUT',
  'E_BUG_REPORT_CONFIRM_REQUIRED',
  'E_BUG_REPORT_RATE_LIMITED',
  'E_BUG_REPORT_DUPLICATE',
  'E_BUG_REPORT_SENSITIVE_CONTENT',
  'E_BUG_REPORT_UNAVAILABLE',
  'E_BUG_REPORT_UPSTREAM_ERROR',
  // `client.ts` reports an unreachable relay as NETWORK; preserving it keeps the
  // copy "check your connection" instead of degrading to a generic upstream error.
  'E_BUG_REPORT_NETWORK',
  'E_BUG_REPORT_UNTRUSTED_SENDER',
])

/**
 * Open the in-app report modal by broadcasting a window event. `AppShell` owns
 * the only listener and mounts the modal exactly once, so every entry point
 * (rail row, About section, error boundary) shares one instance.
 *
 * This NEVER navigates anywhere: no browser tab, no new-issue web page, no
 * repository URL is opened from an entry-point click.
 */
export function openBugReportModal(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(OPEN_BUG_REPORT_EVENT))
}

/**
 * Mint a relay idempotency key. Two submits of the same key can only ever create
 * one issue, so a double click / retried network call is safe by construction.
 */
export function createBugReportSubmissionId(): string {
  const cryptoApi = globalThis.crypto
  const uuid = cryptoApi?.randomUUID?.()
  if (typeof uuid === 'string' && uuid.length > 0) return `br_${uuid.replace(/-/g, '')}`
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoApi.getRandomValues(bytes)
    let hex = ''
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
    return `br_${hex}`
  }
  let random = ''
  for (let i = 0; i < 16; i += 1) random += Math.floor(Math.random() * 16).toString(16)
  return `br_${Date.now().toString(36)}${random}`
}

/** True only for `https://github.com/haoyiyin/fatiaoagent/issues/<digits>`. */
export function isValidIssueReceiptUrl(url: string): boolean {
  return typeof url === 'string' && ISSUE_RECEIPT_URL_RE.test(url)
}

/** Issue number embedded in a valid receipt URL (`null` when the URL is not one). */
export function issueNumberFromReceiptUrl(url: string): number | null {
  if (!isValidIssueReceiptUrl(url)) return null
  const match = ISSUE_RECEIPT_URL_RE.exec(url)
  const parsed = match ? Number(match[1]) : Number.NaN
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Trim + bound validation for the four fields. Title is single-line by contract;
 * the renderer shows one message per field, so the first failure wins:
 * required -> singleLine -> tooShort -> tooLong.
 */
export function validateBugReportDraft(
  draft: BugReportDraft,
):
  | { ok: true; value: { title: string; steps: string; expected: string; actual: string } }
  | { ok: false; fieldErrors: Partial<Record<BugReportFieldKey, BugReportFieldError>> } {
  const trimmed = {
    title: typeof draft?.title === 'string' ? draft.title.trim() : '',
    steps: typeof draft?.steps === 'string' ? draft.steps.trim() : '',
    expected: typeof draft?.expected === 'string' ? draft.expected.trim() : '',
    actual: typeof draft?.actual === 'string' ? draft.actual.trim() : '',
  }
  const fieldErrors: Partial<Record<BugReportFieldKey, BugReportFieldError>> = {}
  for (const key of BUG_REPORT_FIELD_KEYS) {
    const value = trimmed[key]
    const { min, max } = BUG_REPORT_FIELD_LIMITS[key]
    if (value.length === 0) {
      fieldErrors[key] = 'required'
      continue
    }
    if (key === 'title' && /[\r\n]/.test(value)) {
      fieldErrors[key] = 'singleLine'
      continue
    }
    if (value.length < min) {
      fieldErrors[key] = 'tooShort'
      continue
    }
    if (value.length > max) fieldErrors[key] = 'tooLong'
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors }
  return { ok: true, value: trimmed }
}

/**
 * Hand the draft to the main process. Fails CLOSED: the confirmation gate and
 * validation both short-circuit before the bridge is touched, a missing bridge is
 * `UNAVAILABLE`, and a malformed receipt is reported as an upstream error rather
 * than as a success with a bogus issue number.
 */
export async function submitBugReportDraft(input: BugReportSubmitInput): Promise<BugReportSubmitResult> {
  if (!input.confirmPublic) {
    return { ok: false, code: 'E_BUG_REPORT_CONFIRM_REQUIRED', message: '' }
  }
  const validated = validateBugReportDraft(input.draft)
  if (!validated.ok) return { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message: '' }

  const api = typeof window === 'undefined' ? undefined : window.api
  const submit = api?.bugReportSubmit
  if (typeof submit !== 'function') {
    return { ok: false, code: 'E_BUG_REPORT_UNAVAILABLE', message: '' }
  }

  // Exactly these keys. No logs, no session id, no paths, no identity.
  const payload = {
    title: validated.value.title,
    steps: validated.value.steps,
    expected: validated.value.expected,
    actual: validated.value.actual,
    confirmPublic: true as const,
    clientSubmissionId: input.clientSubmissionId,
    locale: normalizeLocale(input.locale),
  }

  let raw: unknown
  try {
    raw = await submit.call(api, payload)
  } catch {
    return { ok: false, code: 'E_BUG_REPORT_NETWORK', message: '' }
  }

  const res = raw as
    | { ok?: unknown; value?: unknown; code?: unknown; message?: unknown; retryAfterSec?: unknown }
    | null
    | undefined

  if (res && res.ok === false) {
    const code = typeof res.code === 'string' && KNOWN_ERROR_CODES.has(res.code) ? res.code : 'E_BUG_REPORT_UPSTREAM_ERROR'
    const retryAfterSec =
      typeof res.retryAfterSec === 'number' && Number.isFinite(res.retryAfterSec) && res.retryAfterSec > 0
        ? Math.ceil(res.retryAfterSec)
        : undefined
    return {
      ok: false,
      code: code as BugReportErrorCode,
      message: typeof res.message === 'string' ? res.message : '',
      ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
    }
  }

  if (!res || res.ok !== true || typeof res.value !== 'object' || res.value === null) {
    return { ok: false, code: 'E_BUG_REPORT_UPSTREAM_ERROR', message: '' }
  }

  const value = res.value as { issueNumber?: unknown; issueUrl?: unknown; deduplicated?: unknown }
  const issueNumber = value.issueNumber
  const issueUrl = value.issueUrl
  if (
    typeof issueNumber !== 'number' ||
    !Number.isInteger(issueNumber) ||
    issueNumber <= 0 ||
    typeof issueUrl !== 'string' ||
    !isValidIssueReceiptUrl(issueUrl) ||
    issueNumberFromReceiptUrl(issueUrl) !== issueNumber
  ) {
    // Never squeeze a malformed reply into a success: the user would chase a
    // link that does not exist.
    return { ok: false, code: 'E_BUG_REPORT_UPSTREAM_ERROR', message: '' }
  }

  return {
    ok: true,
    value: { issueNumber, issueUrl, deduplicated: value.deduplicated === true },
  }
}

/**
 * Open the created issue in the OS browser. Only a strict receipt URL may leave
 * the app; the native bridge is preferred and called exactly once. When the
 * native call rejects or throws we swallow it and never fall back to
 * `window.open` (one click, one page).
 */
export function openIssueReceiptUrl(url: string): boolean {
  if (!isValidIssueReceiptUrl(url)) return false
  const api = typeof window === 'undefined' ? undefined : window.api
  const native = api?.modelAuthOAuthOpenExternal
  if (typeof native === 'function') {
    try {
      void Promise.resolve(native.call(api, url)).catch(() => {
        /* rejected native open is swallowed, never re-routed */
      })
    } catch {
      // A bridge that throws synchronously is swallowed for the same reason.
    }
    return true
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      // Popup blocked / no window: nothing else to do.
    }
  }
  return true
}

/**
 * Copy `text` to the clipboard. Tries the async Clipboard API first (secure
 * contexts / Electron) and falls back to a temporary offscreen textarea +
 * `document.execCommand('copy')` for plain-HTTP WebUI. Returns `true` ONLY when
 * a real copy succeeded — never claims success when no clipboard API exists.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to the execCommand fallback below.
    }
  }
  if (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof document.execCommand === 'function' &&
    document.body
  ) {
    const textarea = document.createElement('textarea')
    textarea.readOnly = true
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    textarea.style.top = '0'
    textarea.style.left = '-9999px'
    document.body.appendChild(textarea)
    try {
      textarea.focus()
      textarea.select()
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(0, text.length)
      }
      const ok = document.execCommand('copy')
      return Boolean(ok)
    } catch {
      return false
    } finally {
      textarea.remove()
    }
  }
  return false
}

function normalizeSeconds(seconds: number | undefined): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return 0
  return Math.max(1, Math.ceil(seconds))
}

/**
 * Localized copy for a submission failure. Every code maps to a `bugReport.err.*`
 * key, so the UI never renders a raw key (and never a raw English sentence in a
 * non-English UI).
 */
export function resolveBugReportErrorMessage(
  locale: string,
  code: BugReportErrorCode,
  retryAfterSec?: number,
): string {
  const normalized = normalizeLocale(locale)
  const seconds = normalizeSeconds(retryAfterSec)
  switch (code) {
    case 'E_BUG_REPORT_CONFIRM_REQUIRED':
      return t(normalized, 'bugReport.err.confirmRequired')
    case 'E_BUG_REPORT_INVALID_INPUT':
      return t(normalized, 'bugReport.err.invalidInput')
    case 'E_BUG_REPORT_RATE_LIMITED':
      return seconds > 0
        ? t(normalized, 'bugReport.err.rateLimitedWait', { seconds })
        : t(normalized, 'bugReport.err.rateLimited')
    case 'E_BUG_REPORT_DUPLICATE':
      return t(normalized, 'bugReport.err.duplicate')
    case 'E_BUG_REPORT_SENSITIVE_CONTENT':
      return t(normalized, 'bugReport.err.sensitiveContent')
    case 'E_BUG_REPORT_UPSTREAM_ERROR':
      return t(normalized, 'bugReport.err.upstream')
    case 'E_BUG_REPORT_NETWORK':
      return t(normalized, 'bugReport.err.network')
    case 'E_BUG_REPORT_UNAVAILABLE':
    // An untrusted-sender rejection is a security answer, not a user error: the
    // service is (from the user's point of view) simply unavailable.
    case 'E_BUG_REPORT_UNTRUSTED_SENDER':
    default:
      return t(normalized, 'bugReport.err.unavailable')
  }
}

/** Localized inline validation copy (min/max filled from the field's own bound). */
export function resolveBugReportFieldErrorMessage(
  locale: string,
  field: BugReportFieldKey,
  error: BugReportFieldError,
): string {
  const normalized = normalizeLocale(locale)
  const { min, max } = BUG_REPORT_FIELD_LIMITS[field]
  switch (error) {
    case 'required':
      return t(normalized, 'bugReport.validation.required')
    case 'tooShort':
      return t(normalized, 'bugReport.validation.tooShort', { min })
    case 'tooLong':
      return t(normalized, 'bugReport.validation.tooLong', { max })
    case 'singleLine':
    default:
      return t(normalized, 'bugReport.validation.singleLine')
  }
}
