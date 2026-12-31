/**
 * Pure helpers for the free-model weekly quota reset time and its auto-refresh
 * schedule. Both quota panels (Settings card + chat pill) render the backend's
 * `resetAt` in LOCAL time as `YYYY-MM-DD-HH-mm-ss`; nothing here derives "+7
 * days" locally, and a missing/zero/invalid value formats to an empty string so
 * the UI can show `—` instead of a fabricated date.
 */

/** Foreground polling cadence while the window is visible (~60s). */
export const FREE_QUOTA_FOREGROUND_REFRESH_MS = 60_000

/** Small cushion so a timer aimed at resetAt lands at/after the instant. */
export const FREE_QUOTA_RESET_TOLERANCE_MS = 250

/** Latest instant the UI can render as a 4-digit-year local timestamp (9999-12-31 UTC). */
const MAX_FREE_QUOTA_RESET_MS = 253_402_300_799_999

function isValidIsoCalendarDate(trimmed: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(trimmed)
  if (!match) return true
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= days[month - 1]
}

/**
 * Whether the quota panels may start/timer network work. Only an explicit
 * `hidden` document is background; missing DOM (tests/SSR) is treated visible.
 */
export function isFreeQuotaDocumentVisible(
  doc: { visibilityState?: string } | null | undefined = typeof document === 'undefined'
    ? null
    : document,
): boolean {
  if (!doc) return true
  return doc.visibilityState !== 'hidden'
}

/**
 * Parse a backend reset timestamp. Accepts an ISO/RFC string, an epoch-ms
 * number or a numeric epoch-ms string. Zero, negative, non-finite and
 * unparsable values are rejected (null) rather than coerced to 1970.
 */
export function parseFreeQuotaResetMs(value: unknown): number | null {
  let ms: number
  if (typeof value === 'number') {
    ms = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      ms = Number(trimmed)
    } else {
      if (!isValidIsoCalendarDate(trimmed)) return null
      ms = Date.parse(trimmed)
    }
  } else {
    return null
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_FREE_QUOTA_RESET_MS) return null
  return ms
}

export interface QuotaResetTimeFormatOptions {
  /** IANA zone override (the UI default is the machine's local zone). */
  timeZone?: string
}

/**
 * Format a reset timestamp as `YYYY-MM-DD-HH-mm-ss` in local wall-clock time
 * (or the supplied IANA timezone). Returns `''` for invalid/missing input.
 */
export function formatFreeQuotaResetLocal(
  value: unknown,
  options: QuotaResetTimeFormatOptions = {},
): string {
  const ms = parseFreeQuotaResetMs(value)
  if (ms === null) return ''
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms))
  } catch {
    return ''
  }
  const pick = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  const year = pick('year')
  const month = pick('month')
  const day = pick('day')
  const hour = pick('hour')
  const minute = pick('minute')
  const second = pick('second')
  if (!year || !month || !day || !hour || !minute || !second) return ''
  if (!/^\d{1,4}$/.test(year)) return ''
  return [
    year.padStart(4, '0'),
    month.padStart(2, '0'),
    day.padStart(2, '0'),
    hour.padStart(2, '0'),
    minute.padStart(2, '0'),
    second.padStart(2, '0'),
  ].join('-')
}

/**
 * Foreground timer delay: min(interval, future resetAt - now + tolerance).
 * Past/invalid reset times fall back to the normal foreground interval; the
 * one-shot due refresh is driven separately by shouldFetchForResetReached().
 */
export function computeFreeQuotaForegroundDelay(
  resetAt: unknown,
  nowMs: number,
  intervalMs: number = FREE_QUOTA_FOREGROUND_REFRESH_MS,
): number {
  const safeInterval =
    Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : FREE_QUOTA_FOREGROUND_REFRESH_MS
  const resetMs = parseFreeQuotaResetMs(resetAt)
  if (resetMs === null || !Number.isFinite(nowMs)) return safeInterval
  const remaining = resetMs - nowMs
  if (!Number.isFinite(remaining) || remaining <= 0) return safeInterval
  return Math.max(
    0,
    Math.min(safeInterval, remaining + FREE_QUOTA_RESET_TOLERANCE_MS),
  )
}

/**
 * Whether the backend reset time has been reached AND not yet consumed. One
 * fetch per reset value: passing the value the last fetch came from as
 * `handledResetAt` returns false even if the backend keeps returning the same
 * past timestamp, so a reached reset can never spin the poller.
 */
export function shouldFetchForResetReached(
  resetAt: unknown,
  handledResetAt: unknown,
  nowMs: number,
): boolean {
  if (resetAt === null || resetAt === undefined) return false
  const target = typeof resetAt === 'string' ? resetAt.trim() : resetAt
  if (typeof target === 'string' && !target) return false
  const resetMs = parseFreeQuotaResetMs(target)
  if (resetMs === null) return false
  if (!Number.isFinite(nowMs) || nowMs < resetMs) return false
  const handled =
    typeof handledResetAt === 'string' ? handledResetAt.trim() : handledResetAt
  return handled !== target
}
