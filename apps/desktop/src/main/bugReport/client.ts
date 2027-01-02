import { z } from 'zod'

export const FIXED_BUG_REPORT_REPO = 'haoyiyin/fatiaoagent'
export const DEFAULT_BUG_REPORT_ORIGIN = 'https://fatiaoagent-feedback.haoyi.workers.dev'
export const BUG_REPORT_PATH = '/api/public/fatiaoagent/bug-reports'
export const DEFAULT_BUG_REPORT_ENDPOINT = `${DEFAULT_BUG_REPORT_ORIGIN}${BUG_REPORT_PATH}`
export const BUG_REPORT_ENDPOINT_ENV = 'FATIAO_BUG_REPORT_ENDPOINT'
export const BUG_REPORT_BASE_URL_ENV = 'FATIAO_BUG_REPORT_BASE_URL'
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
export const ISSUE_RECEIPT_URL_RE =
  /^https:\/\/github\.com\/haoyiyin\/fatiaoagent\/issues\/(\d+)$/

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

export interface BugReportSubmitInput {
  title: string
  steps: string
  expected: string
  actual: string
  confirmPublic: true
  clientSubmissionId: string
  locale?: string
}

export interface BugReportReceipt {
  issueNumber: number
  issueUrl: string
  deduplicated: boolean
}

export type BugReportSubmitResult =
  | { ok: true; value: BugReportReceipt }
  | { ok: false; code: BugReportErrorCode; message: string; retryAfterSec?: number }

const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function validateEndpointUrl(raw: string): string {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Invalid bug report endpoint URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('Bug report endpoint URL must not contain credentials')
  }
  if (url.hash !== '') {
    throw new Error('Bug report endpoint URL must not contain a fragment')
  }
  if (url.protocol === 'https:') return trimmed
  if (url.protocol === 'http:' && LOOPBACK_HTTP_HOSTS.has(url.hostname)) return trimmed
  throw new Error('Bug report endpoint URL must use https (or loopback http)')
}

export function resolveBugReportEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env[BUG_REPORT_ENDPOINT_ENV] ?? '').trim()
  if (explicit) return validateEndpointUrl(explicit)

  const base = (env[BUG_REPORT_BASE_URL_ENV] ?? '').trim()
  if (base) {
    const validBase = validateEndpointUrl(base).replace(/\/+$/, '')
    return `${validBase}${BUG_REPORT_PATH}`
  }

  return DEFAULT_BUG_REPORT_ENDPOINT
}

const BugReportSubmitSchema = z
  .object({
    title: z.string(),
    steps: z.string(),
    expected: z.string(),
    actual: z.string(),
    confirmPublic: z.literal(true),
    clientSubmissionId: z.string().regex(/^[a-zA-Z0-9_-]{16,64}$/),
    locale: z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/).optional(),
  })
  .strict()

const TITLE_FORBIDDEN_RE = /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
/** Control characters that are never meaningful inside a multi-line body field. */
const MULTILINE_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/

type ValidationResult =
  | { ok: true; data: BugReportSubmitInput }
  | {
      ok: false
      code: 'E_BUG_REPORT_CONFIRM_REQUIRED' | 'E_BUG_REPORT_INVALID_INPUT'
      message: string
    }

function invalid(message: string): ValidationResult {
  return { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message }
}

/**
 * Shared normalisation + bounds check for the three multi-line fields.
 *
 * `relay.mjs#validateLongField` applies exactly this pair of rules (CRLF folded to
 * LF, then control characters rejected) to `steps`, `expected` and `actual`.
 * Keeping main symmetrical means the app never ships a body the relay will reject
 * for a reason the user cannot see, and never rejects locally a body the relay
 * would have accepted.
 */
function validateMultilineField(
  raw: string,
  label: string,
  min: number,
  max: number,
): { ok: true; value: string } | { ok: false; message: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (MULTILINE_CONTROL_RE.test(normalized)) {
    return { ok: false, message: `${label} contains unsupported control characters.` }
  }
  const value = normalized.trim()
  if (value.length < min || value.length > max) {
    return { ok: false, message: `${label} must be between ${min} and ${max} characters.` }
  }
  return { ok: true, value }
}

export function validateBugReportSubmitInput(raw: unknown): ValidationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('Bug report input must be an object.')
  }
  if ((raw as { confirmPublic?: unknown }).confirmPublic !== true) {
    return {
      ok: false,
      code: 'E_BUG_REPORT_CONFIRM_REQUIRED',
      message: 'Public confirmation is required before submitting a bug report.',
    }
  }

  const parsed = BugReportSubmitSchema.safeParse(raw)
  if (!parsed.success) {
    return invalid('Invalid bug report input.')
  }

  const titleRaw = parsed.data.title
  if (TITLE_FORBIDDEN_RE.test(titleRaw)) {
    return invalid('Title must be a single line without control characters.')
  }
  const title = titleRaw.trim()
  if (title.length < BUG_REPORT_LIMITS.titleMin || title.length > BUG_REPORT_LIMITS.titleMax) {
    return invalid(
      `Title must be between ${BUG_REPORT_LIMITS.titleMin} and ${BUG_REPORT_LIMITS.titleMax} characters.`,
    )
  }

  const stepsCheck = validateMultilineField(
    parsed.data.steps,
    'Steps',
    BUG_REPORT_LIMITS.stepsMin,
    BUG_REPORT_LIMITS.stepsMax,
  )
  if (!stepsCheck.ok) return invalid(stepsCheck.message)
  const steps = stepsCheck.value

  const expectedCheck = validateMultilineField(
    parsed.data.expected,
    'Expected result',
    BUG_REPORT_LIMITS.expectedMin,
    BUG_REPORT_LIMITS.expectedMax,
  )
  if (!expectedCheck.ok) return invalid(expectedCheck.message)
  const expected = expectedCheck.value

  const actualCheck = validateMultilineField(
    parsed.data.actual,
    'Actual result',
    BUG_REPORT_LIMITS.actualMin,
    BUG_REPORT_LIMITS.actualMax,
  )
  if (!actualCheck.ok) return invalid(actualCheck.message)
  const actual = actualCheck.value

  const locale = parsed.data.locale
  return {
    ok: true,
    data: {
      title,
      steps,
      expected,
      actual,
      confirmPublic: true,
      clientSubmissionId: parsed.data.clientSubmissionId,
      ...(locale !== undefined ? { locale } : {}),
    },
  }
}

function parsePositiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const n = Number(trimmed)
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  }
  return undefined
}

function readRetryAfter(res: Response, body: Record<string, unknown> | null): number | undefined {
  let headerValue: unknown
  try {
    headerValue = res.headers?.get?.('retry-after')
  } catch {
    headerValue = undefined
  }
  const fromHeader = parsePositiveInteger(headerValue)
  if (fromHeader !== undefined) return fromHeader
  return parsePositiveInteger(body?.retryAfterSec)
}

function failure(
  code: BugReportErrorCode,
  message: string,
  retryAfterSec?: number,
): BugReportSubmitResult {
  return {
    ok: false,
    code,
    message,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  }
}

export async function submitBugReport(
  rawInput: unknown,
  opts?: {
    endpoint?: string
    env?: NodeJS.ProcessEnv
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  },
): Promise<BugReportSubmitResult> {
  const validated = validateBugReportSubmitInput(rawInput)
  if (!validated.ok) {
    return { ok: false, code: validated.code, message: validated.message }
  }

  let endpoint: string
  try {
    endpoint =
      opts?.endpoint !== undefined
        ? validateEndpointUrl(opts.endpoint)
        : resolveBugReportEndpoint(opts?.env)
  } catch (err) {
    return failure(
      'E_BUG_REPORT_UNAVAILABLE',
      err instanceof Error ? err.message : 'Invalid bug report endpoint.',
    )
  }

  const fetchImpl = opts?.fetch ?? globalThis.fetch
  const timeoutMs = opts?.timeoutMs ?? 15_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  const input = validated.data
  const payload = {
    title: input.title,
    steps: input.steps,
    expected: input.expected,
    actual: input.actual,
    confirmPublic: true as const,
    clientSubmissionId: input.clientSubmissionId,
    ...(input.locale ? { locale: input.locale } : {}),
  }

  let res: Response
  let body: Record<string, unknown> | null = null
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    try {
      const parsed: unknown = await res.json()
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
    } catch {
      body = null
    }
  } catch {
    return failure('E_BUG_REPORT_NETWORK', 'Unable to reach bug report service.')
  } finally {
    clearTimeout(timer)
  }

  if (res.ok) {
    const issueNumber = body?.issueNumber
    const issueUrl = body?.issueUrl
    const match =
      typeof issueUrl === 'string' ? ISSUE_RECEIPT_URL_RE.exec(issueUrl) : null
    if (
      body?.ok !== true ||
      typeof issueNumber !== 'number' ||
      !Number.isInteger(issueNumber) ||
      issueNumber <= 0 ||
      typeof issueUrl !== 'string' ||
      !match ||
      Number(match[1]) !== issueNumber
    ) {
      return failure(
        'E_BUG_REPORT_UPSTREAM_ERROR',
        'Invalid receipt returned by bug report service.',
      )
    }
    return {
      ok: true,
      value: {
        issueNumber,
        issueUrl,
        deduplicated: body.deduplicated === true,
      },
    }
  }

  const serverCode = typeof body?.code === 'string' ? body.code : undefined
  const retryAfterSec = readRetryAfter(res, body)

  if (res.status === 429 || serverCode === 'E_BUG_REPORT_RATE_LIMITED') {
    return failure(
      'E_BUG_REPORT_RATE_LIMITED',
      'Bug report service is rate limited. Try again later.',
      retryAfterSec,
    )
  }
  if (res.status === 409 || serverCode === 'E_BUG_REPORT_DUPLICATE') {
    return failure('E_BUG_REPORT_DUPLICATE', 'This bug report was already submitted.')
  }
  if (res.status === 422 || serverCode === 'E_BUG_REPORT_SENSITIVE_CONTENT') {
    return failure(
      'E_BUG_REPORT_SENSITIVE_CONTENT',
      'Sensitive information detected. Remove keys, tokens, emails, or personal paths and try again.',
    )
  }
  if (
    res.status === 400 ||
    res.status === 413 ||
    res.status === 415 ||
    serverCode === 'E_BUG_REPORT_CONFIRM_REQUIRED' ||
    serverCode === 'E_BUG_REPORT_INVALID_INPUT'
  ) {
    if (serverCode === 'E_BUG_REPORT_CONFIRM_REQUIRED') {
      return failure(
        'E_BUG_REPORT_CONFIRM_REQUIRED',
        'Public confirmation is required before submitting a bug report.',
      )
    }
    return failure('E_BUG_REPORT_INVALID_INPUT', 'Bug report input was rejected as invalid.')
  }
  if (res.status === 503 || serverCode === 'E_BUG_REPORT_UNAVAILABLE') {
    return failure(
      'E_BUG_REPORT_UNAVAILABLE',
      'Bug report service is temporarily unavailable.',
      retryAfterSec,
    )
  }
  return failure('E_BUG_REPORT_UPSTREAM_ERROR', 'Bug report service returned an unexpected error.')
}
