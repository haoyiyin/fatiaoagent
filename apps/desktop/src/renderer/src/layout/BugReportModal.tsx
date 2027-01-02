/**
 * In-app, login-free Bug Report form.
 *
 * One modal instance is mounted by `AppShell` and opened by the three long-lived
 * entry points (rail row, About section, error boundary) through
 * `openBugReportModal()`. Nothing here redirects to GitHub: the draft goes to
 * `submitBugReportDraft()` -> `window.api.bugReportSubmit`, and only the created
 * issue link may leave the app. No logs, chats, paths or identity are collected —
 * see `bugReport.ts` for the privacy contract this file must not weaken.
 *
 * Style notes: every surface that needs a colour uses an `--ft-*` token (no bare
 * hex), `--ft-border` is already a border SHORTHAND so it is passed to `border`
 * as a whole value (never prefixed with a width/style — that emits an invalid
 * double shorthand and the declaration is dropped), and all copy is localized
 * through `t()`.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Checkbox, Input, Modal, Typography } from 'antd'
import { t } from '../i18n/i18n'
import { isWebRuntime } from '../web/webIpcClient'
import {
  BUG_REPORT_LIMITS,
  BUG_REPORT_REPO,
  copyTextToClipboard,
  createBugReportSubmissionId,
  openIssueReceiptUrl,
  resolveBugReportErrorMessage,
  resolveBugReportFieldErrorMessage,
  submitBugReportDraft,
  validateBugReportDraft,
  type BugReportDraft,
  type BugReportErrorCode,
  type BugReportFieldError,
  type BugReportFieldKey,
  type BugReportReceipt,
} from './bugReport'

export interface BugReportModalProps {
  open: boolean
  locale: string
  onClose: () => void
}

const EMPTY_DRAFT: BugReportDraft = { title: '', steps: '', expected: '', actual: '' }

/** Inset callout / receipt surface (`--ft-border` is already a full border). */
const panelStyle = {
  border: 'var(--ft-border)',
  background: 'var(--ft-bg-muted)',
  borderRadius: 'var(--ft-radius-md)',
} as const

const hintStyle = {
  color: 'var(--ft-text-secondary)',
  fontSize: 12,
} as const

const errorTextStyle = {
  color: 'var(--ft-danger-text)',
  fontSize: 12,
} as const

const labelStyle = {
  color: 'var(--ft-text-title)',
} as const

export function BugReportModal({ open, locale, onClose }: BugReportModalProps): JSX.Element {
  const [draft, setDraft] = useState<BugReportDraft>(EMPTY_DRAFT)
  const [confirmPublic, setConfirmPublic] = useState(false)
  const [clientSubmissionId, setClientSubmissionId] = useState<string>(() => createBugReportSubmissionId())
  const [submitting, setSubmitting] = useState(false)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [touched, setTouched] = useState<Partial<Record<BugReportFieldKey, boolean>>>({})
  const [error, setError] = useState<{ code: BugReportErrorCode; retryAfterSec?: number } | null>(null)
  const [cooldownLeft, setCooldownLeft] = useState(0)
  const [receipt, setReceipt] = useState<BugReportReceipt | null>(null)
  const [copied, setCopied] = useState(false)

  /** Synchronous double-click guard: `submitting` state lands one render late. */
  const inFlightRef = useRef(false)
  /** True once a report was actually filed, so re-opening starts clean. */
  const hadReceiptRef = useRef(false)

  // Re-opening after a SUCCESSFUL submit must start from a blank form with a new
  // idempotency key. Closing mid-draft (or after an error) keeps the draft, so the
  // user's text and the original key survive a dismiss-and-return.
  useEffect(() => {
    if (!open) return
    if (!hadReceiptRef.current) return
    hadReceiptRef.current = false
    setDraft(EMPTY_DRAFT)
    setConfirmPublic(false)
    setClientSubmissionId(createBugReportSubmissionId())
    setSubmitting(false)
    setSubmitAttempted(false)
    setTouched({})
    setError(null)
    setCooldownLeft(0)
    setReceipt(null)
    setCopied(false)
  }, [open])

  // Rate-limit countdown. The cleanup clears the pending tick on close/unmount.
  useEffect(() => {
    if (cooldownLeft <= 0) return
    const timer = setTimeout(() => {
      setCooldownLeft((left) => (left > 0 ? left - 1 : 0))
    }, 1000)
    return () => clearTimeout(timer)
  }, [cooldownLeft])

  // "Copied" confirmation. The cleanup clears the timer if the modal unmounts.
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const validation = useMemo(() => validateBugReportDraft(draft), [draft])
  const fieldErrors: Partial<Record<BugReportFieldKey, BugReportFieldError>> = validation.ok
    ? {}
    : validation.fieldErrors

  const visibleFieldError = (field: BugReportFieldKey): BugReportFieldError | undefined =>
    touched[field] || submitAttempted ? fieldErrors[field] : undefined

  const updateField = (field: BugReportFieldKey, value: string): void => {
    setDraft((prev) => ({ ...prev, [field]: value }))
    if (
      error &&
      (error.code === 'E_BUG_REPORT_INVALID_INPUT' ||
        error.code === 'E_BUG_REPORT_DUPLICATE' ||
        error.code === 'E_BUG_REPORT_SENSITIVE_CONTENT')
    ) {
      // A revised draft is a NEW report: the duplicate key must not follow it, and
      // a stale "check the form" banner must not outlive the edit. A sensitive-content
      // rejection keeps the same draft/key so the user can redact and retry cleanly.
      if (error.code === 'E_BUG_REPORT_DUPLICATE') setClientSubmissionId(createBugReportSubmissionId())
      setError(null)
    }
  }

  const markTouched = (field: BugReportFieldKey): void => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }))
  }

  const submit = async (): Promise<void> => {
    if (inFlightRef.current) return
    setSubmitAttempted(true)
    if (!confirmPublic || !validation.ok) return
    inFlightRef.current = true
    setSubmitting(true)
    try {
      const result = await submitBugReportDraft({ draft, confirmPublic, clientSubmissionId, locale })
      if (result.ok) {
        hadReceiptRef.current = true
        setReceipt(result.value)
        setError(null)
        setCooldownLeft(0)
        return
      }
      setError(
        result.retryAfterSec === undefined
          ? { code: result.code }
          : { code: result.code, retryAfterSec: result.retryAfterSec },
      )
      if (result.code === 'E_BUG_REPORT_RATE_LIMITED' && result.retryAfterSec !== undefined) {
        setCooldownLeft(Math.max(0, Math.ceil(result.retryAfterSec)))
      }
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  const submitAnother = (): void => {
    hadReceiptRef.current = false
    setDraft(EMPTY_DRAFT)
    setConfirmPublic(false)
    setClientSubmissionId(createBugReportSubmissionId())
    setSubmitAttempted(false)
    setTouched({})
    setError(null)
    setCooldownLeft(0)
    setReceipt(null)
    setCopied(false)
  }

  const copyIssueUrl = async (): Promise<void> => {
    if (!receipt) return
    const ok = await copyTextToClipboard(receipt.issueUrl)
    if (ok) setCopied(true)
  }

  const webMode = isWebRuntime()
  const cooldownSeconds = cooldownLeft > 0 ? cooldownLeft : 0
  const submitLabel =
    cooldownSeconds > 0
      ? t(locale, 'bugReport.form.cooldown', { seconds: cooldownSeconds })
      : submitting
        ? t(locale, 'bugReport.form.submitting')
        : error !== null
          ? t(locale, 'bugReport.form.retry')
          : t(locale, 'bugReport.form.submit')

  return (
    <Modal
      open={open}
      title={t(locale, 'bugReport.modal.title')}
      className="ft-bug-report-modal"
      destroyOnHidden
      centered
      width={560}
      maskClosable={!submitting}
      closable={!submitting}
      keyboard={!submitting}
      onCancel={() => {
        if (!submitting) onClose()
      }}
      styles={{
        body: { maxHeight: 'calc(var(--ft-vvh, 100dvh) - 180px)', overflowY: 'auto', overflowX: 'hidden' },
      }}
      footer={
        receipt ? null : (
          <div className="ft-bug-report-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
            <Button onClick={() => onClose()} disabled={submitting}>
              {t(locale, 'bugReport.form.cancel')}
            </Button>
            <Button
              type="primary"
              loading={submitting}
              disabled={submitting || !confirmPublic || !validation.ok || cooldownSeconds > 0}
              onClick={() => void submit()}
              data-ft-bug-report-submit="1"
            >
              {submitLabel}
            </Button>
          </div>
        )
      }
    >
      {receipt ? (
        <div
          data-ft-bug-report-receipt="1"
          style={{ ...panelStyle, display: 'flex', flexDirection: 'column', gap: 10, padding: 14 }}
        >
          <Typography.Text strong style={{ ...labelStyle, fontSize: 15 }}>
            {t(locale, 'bugReport.receipt.title')}
          </Typography.Text>
          <Typography.Text style={{ color: 'var(--ft-text-secondary)' }}>
            {receipt.deduplicated
              ? t(locale, 'bugReport.receipt.deduplicated', { number: receipt.issueNumber })
              : t(locale, 'bugReport.receipt.desc', { number: receipt.issueNumber })}
          </Typography.Text>
          <a
            data-ft-bug-report-issue-link="1"
            href={receipt.issueUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (!webMode) {
                e.preventDefault()
                openBugIssue(receipt)
              }
            }}
            style={{
              color: 'var(--ft-focus)',
              wordBreak: 'break-all',
              fontFamily: 'var(--ft-mono)',
              fontSize: 12,
              textDecoration: 'underline',
            }}
          >
            {receipt.issueUrl}
          </a>
          <div className="ft-bug-report-receipt-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              onClick={() => void copyIssueUrl()}
              style={{ minHeight: 36 }}
              data-ft-bug-report-copy="1"
            >
              {copied ? t(locale, 'bugReport.receipt.copied') : t(locale, 'bugReport.receipt.copyUrl')}
            </Button>
            {webMode ? (
              <Button
                href={receipt.issueUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ minHeight: 36 }}
                data-ft-bug-report-open-issue="1"
              >
                {t(locale, 'bugReport.receipt.openIssue')}
              </Button>
            ) : (
              <Button
                style={{ minHeight: 36 }}
                onClick={() => openBugIssue(receipt)}
                data-ft-bug-report-open-issue="1"
              >
                {t(locale, 'bugReport.receipt.openIssue')}
              </Button>
            )}
            <Button
              type="primary"
              onClick={submitAnother}
              style={{ minHeight: 36 }}
              data-ft-bug-report-another="1"
            >
              {t(locale, 'bugReport.receipt.submitAnother')}
            </Button>
            <Button onClick={() => onClose()} style={{ minHeight: 36 }} data-ft-bug-report-close="1">
              {t(locale, 'bugReport.receipt.close')}
            </Button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div data-ft-bug-report-privacy="1" style={{ ...panelStyle, padding: '10px 12px' }}>
            <Typography.Text style={{ color: 'var(--ft-text-secondary)', fontSize: 12 }}>
              {t(locale, 'bugReport.modal.privacyNotice', { repo: BUG_REPORT_REPO })}
            </Typography.Text>
          </div>

          {error ? (
            <div data-ft-bug-report-error="1">
              <Alert
                type="error"
                showIcon
                message={resolveBugReportErrorMessage(
                  locale,
                  error.code,
                  cooldownSeconds > 0 ? cooldownSeconds : error.retryAfterSec,
                )}
              />
            </div>
          ) : null}

          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={labelStyle}>
                {t(locale, 'bugReport.form.titleLabel')}
              </Typography.Text>
              <Typography.Text style={hintStyle}>
                {draft.title.length}/{BUG_REPORT_LIMITS.titleMax}
              </Typography.Text>
            </div>
            <Input
              data-ft-bug-report-title="1"
              value={draft.title}
              maxLength={BUG_REPORT_LIMITS.titleMax}
              disabled={submitting}
              placeholder={t(locale, 'bugReport.form.titlePlaceholder')}
              onChange={(e) => updateField('title', e.target.value)}
              onBlur={() => markTouched('title')}
            />
            {renderFieldError(locale, 'title', visibleFieldError('title'))}
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={labelStyle}>
                {t(locale, 'bugReport.form.stepsLabel')}
              </Typography.Text>
              <Typography.Text style={hintStyle}>
                {draft.steps.length}/{BUG_REPORT_LIMITS.stepsMax}
              </Typography.Text>
            </div>
            <Input.TextArea
              data-ft-bug-report-steps="1"
              value={draft.steps}
              rows={4}
              maxLength={BUG_REPORT_LIMITS.stepsMax}
              disabled={submitting}
              placeholder={t(locale, 'bugReport.form.stepsPlaceholder')}
              onChange={(e) => updateField('steps', e.target.value)}
              onBlur={() => markTouched('steps')}
            />
            {renderFieldError(locale, 'steps', visibleFieldError('steps'))}
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={labelStyle}>
                {t(locale, 'bugReport.form.expectedLabel')}
              </Typography.Text>
              <Typography.Text style={hintStyle}>
                {draft.expected.length}/{BUG_REPORT_LIMITS.expectedMax}
              </Typography.Text>
            </div>
            <Input.TextArea
              data-ft-bug-report-expected="1"
              value={draft.expected}
              rows={3}
              maxLength={BUG_REPORT_LIMITS.expectedMax}
              disabled={submitting}
              placeholder={t(locale, 'bugReport.form.expectedPlaceholder')}
              onChange={(e) => updateField('expected', e.target.value)}
              onBlur={() => markTouched('expected')}
            />
            {renderFieldError(locale, 'expected', visibleFieldError('expected'))}
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={labelStyle}>
                {t(locale, 'bugReport.form.actualLabel')}
              </Typography.Text>
              <Typography.Text style={hintStyle}>
                {draft.actual.length}/{BUG_REPORT_LIMITS.actualMax}
              </Typography.Text>
            </div>
            <Input.TextArea
              data-ft-bug-report-actual="1"
              value={draft.actual}
              rows={3}
              maxLength={BUG_REPORT_LIMITS.actualMax}
              disabled={submitting}
              placeholder={t(locale, 'bugReport.form.actualPlaceholder')}
              onChange={(e) => updateField('actual', e.target.value)}
              onBlur={() => markTouched('actual')}
            />
            {renderFieldError(locale, 'actual', visibleFieldError('actual'))}
          </div>

          <div data-ft-bug-report-confirm="1">
            <Checkbox
              checked={confirmPublic}
              disabled={submitting}
              onChange={(e) => setConfirmPublic(e.target.checked)}
            >
              <Typography.Text style={{ color: 'var(--ft-text-secondary)' }}>
                {t(locale, 'bugReport.form.confirmPublic', { repo: BUG_REPORT_REPO })}
              </Typography.Text>
            </Checkbox>
          </div>
        </div>
      )}
    </Modal>
  )
}

/** Inline per-field message, or nothing while the field is untouched and valid. */
function renderFieldError(
  locale: string,
  field: BugReportFieldKey,
  error: BugReportFieldError | undefined,
): JSX.Element | null {
  if (!error) return null
  return (
    <div style={{ marginTop: 4 }}>
      <Typography.Text style={errorTextStyle}>
        {resolveBugReportFieldErrorMessage(locale, field, error)}
      </Typography.Text>
    </div>
  )
}

/** Open the created issue through the validated receipt gate. */
function openBugIssue(receipt: BugReportReceipt): void {
  openIssueReceiptUrl(receipt.issueUrl)
}

export default BugReportModal
