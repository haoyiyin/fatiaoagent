import { useEffect, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Input,
  Modal,
  Radio,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
} from 'antd'
import {
  CloudUploadOutlined,
  CopyOutlined,
  GithubOutlined,
  LinkOutlined,
} from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'
import {
  formatBytes,
  pickItemDescription,
  type MarketGitHubBotSummary,
  type MarketGitHubCredentialChoice,
  type MarketGitHubCredentialsResponse,
  type MarketGitHubVerifyResult,
  type MarketKind,
  type MarketPublishCandidate,
  type MarketPublishPreview,
  type MarketPublishResult,
} from './marketTypes'

const api = (): Window['api'] => (window as unknown as Window).api

/** Unwrap the IPC envelope, tolerating a bare payload. */
function unwrap<T>(res: unknown): T | null {
  if (res === null || typeof res !== 'object') return null
  const row = res as Record<string, unknown>
  if (row.ok === true) return (row.value ?? null) as T | null
  if (row.ok === false) return null
  return res as T
}

function ipcFailed(res: unknown): boolean {
  return Boolean(res && typeof res === 'object' && (res as { ok?: unknown }).ok === false)
}

/** Pull the structured error out of a failed IPC envelope. */
function ipcError(res: unknown): { message?: string; fatiaoCode?: string } | null {
  if (res === null || typeof res !== 'object') return null
  const row = res as Record<string, unknown>
  if (row.ok === true) return null
  const message =
    typeof row.message === 'string' && row.message.trim() !== '' ? row.message : undefined
  const fatiaoCode =
    typeof row.fatiaoCode === 'string' && row.fatiaoCode.trim() !== ''
      ? row.fatiaoCode
      : undefined
  if (message === undefined && fatiaoCode === undefined) return null
  return {
    ...(message !== undefined ? { message } : {}),
    ...(fatiaoCode !== undefined ? { fatiaoCode } : {}),
  }
}

function describeFailure(
  err: { message?: string; fatiaoCode?: string } | null,
  fallback: string,
): string {
  if (err?.message) return err.message
  if (err?.fatiaoCode) return err.fatiaoCode
  return fallback
}

function extractCandidates(value: unknown): MarketPublishCandidate[] | null {
  if (Array.isArray(value)) return value as MarketPublishCandidate[]
  if (value && typeof value === 'object') {
    const items = (value as { items?: unknown }).items
    if (Array.isArray(items)) return items as MarketPublishCandidate[]
  }
  return null
}

const LICENSES = ['MIT', 'Apache-2.0', 'GPL-3.0', 'AGPL-3.0', 'none'] as const

type CopyTarget = 'url' | null

export default function CommunityPublishModal({
  open,
  kind,
  activeBotId = 'default',
  onClose,
  onPublished,
}: {
  open: boolean
  kind: MarketKind
  activeBotId?: string
  onClose: () => void
  onPublished?: () => void
}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const aliveRef = useRef(true)
  const sessionRef = useRef(0)
  const loadSeqRef = useRef(0)
  const scanSeqRef = useRef(0)
  const verifySeqRef = useRef(0)
  const publishInFlightRef = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repoNameEditedRef = useRef(false)

  const [bots, setBots] = useState<MarketGitHubBotSummary[]>([])
  const [credentials, setCredentials] = useState<MarketGitHubCredentialChoice[]>([])
  const [credentialsLoading, setCredentialsLoading] = useState(false)
  const [credentialsError, setCredentialsError] = useState<string | null>(null)
  const [selectedBotId, setSelectedBotId] = useState(activeBotId || 'default')
  const [selectedCredentialId, setSelectedCredentialId] = useState('')
  const [verifyResult, setVerifyResult] = useState<MarketGitHubVerifyResult | null>(null)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [showAddToken, setShowAddToken] = useState(false)
  const [newTokenLabel, setNewTokenLabel] = useState('GitHub Token')
  const [newTokenSecret, setNewTokenSecret] = useState('')
  const [savingToken, setSavingToken] = useState(false)
  const [saveTokenError, setSaveTokenError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const [candidates, setCandidates] = useState<MarketPublishCandidate[]>([])
  const [candidatesLoading, setCandidatesLoading] = useState(false)
  const [candidatesError, setCandidatesError] = useState<string | null>(null)

  const [selectedSlug, setSelectedSlug] = useState('')
  const [repoName, setRepoName] = useState('')
  const [description, setDescription] = useState('')
  const [license, setLicense] = useState<string>('MIT')
  const [generateReadme, setGenerateReadme] = useState(true)
  const [commitMessage, setCommitMessage] = useState('')

  const [scanning, setScanning] = useState(false)
  const [preview, setPreview] = useState<MarketPublishPreview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [confirmedPublic, setConfirmedPublic] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<string | null>(null)
  const [result, setResult] = useState<MarketPublishResult | null>(null)
  const [copied, setCopied] = useState<CopyTarget>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const invalidatePreview = () => {
    setPreview(null)
    setConfirmedPublic(false)
    setPublishError(null)
    scanSeqRef.current += 1
    setScanning(false)
  }

  const cancelVerify = () => {
    verifySeqRef.current += 1
    setVerifying(false)
  }

  const isCurrentSession = (session: number): boolean =>
    aliveRef.current && session === sessionRef.current

  const runVerify = async (botId: string, credentialId: string) => {
    if (!botId || !credentialId) return
    const session = sessionRef.current
    const verifyId = ++verifySeqRef.current
    const stillCurrent = (): boolean =>
      isCurrentSession(session) && verifyId === verifySeqRef.current
    setVerifying(true)
    setVerifyError(null)
    setVerifyResult(null)
    try {
      const res = await api().market.verifyGitHubCredential({ botId, credentialId })
      if (!stillCurrent()) return
      const value = unwrap<MarketGitHubVerifyResult>(res)
      if (!value) {
        setVerifyError(
          describeFailure(ipcError(res), t(locale, 'market.publish.verifyFailed')),
        )
        return
      }
      if (value.valid) {
        setVerifyResult(value)
        setVerifyError(null)
      } else {
        setVerifyResult(null)
        setVerifyError(value.message || t(locale, 'market.publish.verifyFailed'))
      }
    } catch {
      if (stillCurrent()) setVerifyError(t(locale, 'market.publish.verifyFailed'))
    } finally {
      if (stillCurrent()) setVerifying(false)
    }
  }

  // Load Bot Credentials Vault choices + publishable candidates when the modal
  // opens (or kind changes).
  useEffect(() => {
    sessionRef.current += 1
    scanSeqRef.current += 1
    verifySeqRef.current += 1
    if (!open) return
    const runId = ++loadSeqRef.current
    let cancelled = false
    setBots([])
    setCredentials([])
    setCredentialsLoading(true)
    setCredentialsError(null)
    setSelectedBotId(activeBotId || 'default')
    setSelectedCredentialId('')
    setVerifyResult(null)
    setVerifyError(null)
    setVerifying(false)
    setShowAddToken(false)
    setNewTokenLabel('GitHub Token')
    setNewTokenSecret('')
    setSavingToken(false)
    setSaveTokenError(null)
    setActionError(null)
    setCandidates([])
    setCandidatesLoading(true)
    setCandidatesError(null)
    setSelectedSlug('')
    setRepoName('')
    setDescription('')
    setLicense('MIT')
    setGenerateReadme(true)
    setCommitMessage('')
    setScanning(false)
    setPreview(null)
    setPreviewError(null)
    setConfirmedPublic(false)
    setPublishing(publishInFlightRef.current)
    setPublishError(null)
    setResult(null)
    setCopied(null)
    repoNameEditedRef.current = false

    void (async () => {
      const credentialsPromise = api().market.githubCredentials({})
      const candidatesPromise = api().market.publishCandidates({ kind })
      try {
        const [credentialsRes, candidatesRes] = await Promise.all([
          credentialsPromise,
          candidatesPromise,
        ])
        if (cancelled || !aliveRef.current || runId !== loadSeqRef.current) return
        const credentialsValue = unwrap<MarketGitHubCredentialsResponse>(credentialsRes)
        if (credentialsValue) {
          const nextBots = Array.isArray(credentialsValue.bots) ? credentialsValue.bots : []
          const nextCredentials = Array.isArray(credentialsValue.credentials)
            ? credentialsValue.credentials
            : []
          setBots(nextBots)
          setCredentials(nextCredentials)
          setCredentialsError(null)
          const preferred = activeBotId || 'default'
          const nextBotId = nextBots.some((bot) => bot.id === preferred)
            ? preferred
            : nextBots[0]?.id ?? 'default'
          setSelectedBotId(nextBotId)
          const botCreds = nextCredentials.filter((c) => c.botId === nextBotId)
          setSelectedCredentialId(botCreds[0]?.credentialId ?? '')
          setShowAddToken(botCreds.length === 0)
        } else {
          setBots([])
          setCredentials([])
          setCredentialsError(
            describeFailure(ipcError(credentialsRes), t(locale, 'market.publish.credentialsError')),
          )
          setSelectedBotId(activeBotId || 'default')
          setSelectedCredentialId('')
          setShowAddToken(true)
        }
        setCredentialsLoading(false)
        const list = extractCandidates(unwrap<unknown>(candidatesRes))
        if (list) {
          setCandidates(list)
          setCandidatesError(null)
          if (list.length > 0) {
            const first = list[0]
            setSelectedSlug(first.slug)
            const previous = first.lastPublished?.repo?.split('/')[1]
            setRepoName((previous || `fatiao-${kind}-${first.slug}`).slice(0, 100))
            setDescription(
              pickItemDescription(first, locale) || first.description || '',
            )
          }
        } else {
          setCandidatesError(
            describeFailure(
              ipcError(candidatesRes),
              t(locale, 'market.publish.candidatesError'),
            ),
          )
        }
        setCandidatesLoading(false)
      } catch {
        if (cancelled || !aliveRef.current || runId !== loadSeqRef.current) return
        setCredentialsLoading(false)
        setCandidatesLoading(false)
        setCredentialsError(t(locale, 'market.publish.credentialsError'))
        setCandidatesError(t(locale, 'market.publish.candidatesError'))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [open, kind, activeBotId])

  const copyText = async (target: CopyTarget, value: string) => {
    if (!value) return
    const session = sessionRef.current
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) return
      await navigator.clipboard.writeText(value)
      if (!isCurrentSession(session)) return
      setCopied(target)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (isCurrentSession(session)) setCopied(null)
      }, 2000)
    } catch {
      // Clipboard failures are non-fatal; the value stays visible/selectable.
    }
  }

  const openExternalUrl = async (url: string) => {
    const session = sessionRef.current
    try {
      const res = await api().marketOpenExternal({ url })
      if (!isCurrentSession(session)) return
      if (ipcFailed(res)) {
        setActionError(
          describeFailure(ipcError(res), t(locale, 'market.openExternalFailed')),
        )
      }
    } catch {
      if (isCurrentSession(session)) setActionError(t(locale, 'market.openExternalFailed'))
    }
  }

  const botCredentials = credentials.filter((c) => c.botId === selectedBotId)

  const handleSelectBot = (nextBotId: string) => {
    cancelVerify()
    setSelectedBotId(nextBotId)
    const nextCreds = credentials.filter((c) => c.botId === nextBotId)
    setSelectedCredentialId(nextCreds[0]?.credentialId ?? '')
    setVerifyResult(null)
    setVerifyError(null)
    setShowAddToken(nextCreds.length === 0)
    setNewTokenSecret('')
    setSaveTokenError(null)
  }

  const handleSelectCredential = (nextCredentialId: string) => {
    cancelVerify()
    setSelectedCredentialId(nextCredentialId)
    setVerifyResult(null)
    setVerifyError(null)
  }

  const handleSaveToken = async () => {
    if (savingToken) return
    const secret = newTokenSecret.trim()
    if (!secret) {
      setSaveTokenError(t(locale, 'market.publish.tokenRequired'))
      return
    }
    const session = sessionRef.current
    setSavingToken(true)
    setSaveTokenError(null)
    try {
      const res = await api().botCredentialsCreate(selectedBotId, {
        kind: 'api_key',
        label: newTokenLabel.trim() || 'GitHub Token',
        allowedDomains: ['api.github.com', 'github.com'],
        authScheme: 'bearer',
        allowBashEnv: false,
        apiKey: secret,
      })
      if (!isCurrentSession(session)) return
      const created = unwrap<{ id?: string }>(res)
      if (!created) {
        setSaveTokenError(
          describeFailure(ipcError(res), t(locale, 'market.publish.saveTokenError')),
        )
        return
      }
      setNewTokenSecret('')
      setShowAddToken(false)
      const reloadRes = await api().market.githubCredentials({})
      if (!isCurrentSession(session)) return
      const reloaded = unwrap<MarketGitHubCredentialsResponse>(reloadRes)
      if (!reloaded) {
        setCredentialsError(
          describeFailure(ipcError(reloadRes), t(locale, 'market.publish.credentialsError')),
        )
        return
      }
      const nextBots = Array.isArray(reloaded.bots) ? reloaded.bots : []
      const nextCredentials = Array.isArray(reloaded.credentials) ? reloaded.credentials : []
      setBots(nextBots)
      setCredentials(nextCredentials)
      setCredentialsError(null)
      const createdId = typeof created.id === 'string' ? created.id : ''
      const botCreds = nextCredentials.filter((c) => c.botId === selectedBotId)
      const nextCredentialId =
        createdId && botCreds.some((c) => c.credentialId === createdId)
          ? createdId
          : botCreds[0]?.credentialId ?? ''
      setSelectedCredentialId(nextCredentialId)
      setVerifyResult(null)
      setVerifyError(null)
      if (nextCredentialId) {
        await runVerify(selectedBotId, nextCredentialId)
      }
    } catch {
      if (isCurrentSession(session)) setSaveTokenError(t(locale, 'market.publish.saveTokenError'))
    } finally {
      if (isCurrentSession(session)) setSavingToken(false)
    }
  }

  const handleSelectCandidate = (candidate: MarketPublishCandidate) => {
    setSelectedSlug(candidate.slug)
    invalidatePreview()
    setPreviewError(null)
    setResult(null)
    repoNameEditedRef.current = false
    const previous = candidate.lastPublished?.repo?.split('/')[1]
    setRepoName((previous || `fatiao-${kind}-${candidate.slug}`).slice(0, 100))
    setDescription(pickItemDescription(candidate, locale) || candidate.description || '')
  }

  const handleScanPreview = async () => {
    if (!selectedSlug || !repoName.trim() || scanning) return
    const session = sessionRef.current
    const scanId = ++scanSeqRef.current
    const stillCurrent = (): boolean =>
      isCurrentSession(session) && scanId === scanSeqRef.current
    setScanning(true)
    setPreviewError(null)
    setPublishError(null)
    setPreview(null)
    setConfirmedPublic(false)
    try {
      const res = await api().market.previewPublish({
        kind,
        slug: selectedSlug,
        ...(repoName.trim() ? { repoName: repoName.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(license === 'none' ? {} : { license }),
        generateReadme,
      })
      if (!stillCurrent()) return
      const value = unwrap<MarketPublishPreview>(res)
      if (!value) {
        setPreview(null)
        setConfirmedPublic(false)
        setPreviewError(
          describeFailure(ipcError(res), t(locale, 'market.publish.previewError')),
        )
        return
      }
      setPreview(value)
      setConfirmedPublic(false)
      if (!repoNameEditedRef.current && !repoName.trim() && value.suggestedRepoName) {
        setRepoName(value.suggestedRepoName)
      }
    } catch {
      if (stillCurrent()) {
        setPreview(null)
        setConfirmedPublic(false)
        setPreviewError(t(locale, 'market.publish.previewError'))
      }
    } finally {
      if (stillCurrent()) setScanning(false)
    }
  }

  const handlePublish = async () => {
    if (publishInFlightRef.current) return
    if (
      !preview ||
      !preview.passed ||
      !selectedBotId ||
      !selectedCredentialId ||
      !confirmedPublic ||
      publishing
    ) {
      return
    }
    const session = sessionRef.current
    publishInFlightRef.current = true
    setPublishing(true)
    setPublishError(null)
    setActionError(null)
    try {
      const res = await api().market.publish({
        botId: selectedBotId,
        credentialId: selectedCredentialId,
        kind,
        slug: selectedSlug,
        repoName: repoName.trim(),
        description: description.trim() || undefined,
        license: license === 'none' ? undefined : license,
        commitMessage: commitMessage.trim() || undefined,
        generateReadme,
        confirmHash: preview.packageHash,
        confirmed: true,
      })
      if (!isCurrentSession(session)) return
      const value = unwrap<MarketPublishResult>(res)
      if (!value) {
        setPublishError(
          describeFailure(ipcError(res), t(locale, 'market.publish.publishError')),
        )
        return
      }
      setResult(value)
      onPublished?.()
    } catch {
      if (isCurrentSession(session)) setPublishError(t(locale, 'market.publish.publishError'))
    } finally {
      publishInFlightRef.current = false
      if (aliveRef.current) setPublishing(false)
    }
  }

  const handleToggleAddToken = () => {
    const next = !showAddToken
    setShowAddToken(next)
    setSaveTokenError(null)
    if (!next) setNewTokenSecret('')
  }

  const handleClose = () => {
    sessionRef.current += 1
    loadSeqRef.current += 1
    scanSeqRef.current += 1
    verifySeqRef.current += 1
    setNewTokenSecret('')
    setSaveTokenError(null)
    onClose()
  }

  const licenseOptions = LICENSES.map((value) => ({
    value,
    label: value === 'none' ? t(locale, 'market.publish.licenseNone') : value,
  }))

  const selectedCandidate = candidates.find((candidate) => candidate.slug === selectedSlug)
  const selectedBotHasCredentials = botCredentials.length > 0
  const botOptions = (bots.length > 0 ? bots : [{ id: selectedBotId, name: selectedBotId }]).map(
    (bot) => {
      const count = credentials.filter((c) => c.botId === bot.id).length
      return {
        value: bot.id,
        label: (
          <Space size={6}>
            <span>{bot.name}</span>
            {count > 0 ? (
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                {count}
              </Tag>
            ) : null}
          </Space>
        ),
      }
    },
  )

  return (
    <Modal
      open={open}
      title={t(locale, 'market.publish.title')}
      onCancel={handleClose}
      footer={<Button onClick={handleClose}>{t(locale, 'market.publish.done')}</Button>}
      width={760}
      centered
      styles={{ body: { maxHeight: '70vh', overflowY: 'auto', paddingRight: 4 } }}
      destroyOnClose
    >
      <div className="ft-market-publish">
        <div className="ft-market-detail-label" style={{ fontWeight: 600, marginBottom: 6 }}>
          {t(locale, 'market.publish.section.github')}
        </div>
        {actionError ? (
          <Alert
            type="error"
            showIcon
            message={actionError}
            style={{ marginBottom: 10 }}
          />
        ) : null}
        {credentialsError ? (
          <Alert
            type="error"
            showIcon
            message={credentialsError}
            style={{ marginBottom: 10 }}
          />
        ) : null}
        {credentialsLoading ? (
          <Spin size="small" />
        ) : (
          <>
            <div style={{ marginBottom: 8 }}>
              <div className="ft-market-detail-label">
                {t(locale, 'market.publish.botLabel')}
              </div>
              <Select
                size="small"
                style={{ width: '100%' }}
                value={selectedBotId}
                disabled={publishing || savingToken}
                options={botOptions}
                onChange={(value) => handleSelectBot(String(value))}
              />
            </div>

            {selectedBotHasCredentials ? (
              <div style={{ marginBottom: 8 }}>
                <div className="ft-market-detail-label">
                  {t(locale, 'market.publish.credentialLabel')}
                </div>
                <Space size={8} wrap>
                  <Select
                    size="small"
                    style={{ minWidth: 260 }}
                    value={selectedCredentialId || undefined}
                    disabled={publishing || savingToken}
                    options={botCredentials.map((credential) => ({
                      value: credential.credentialId,
                      label:
                        credential.allowedDomains.length > 0
                          ? `${credential.label} (${credential.allowedDomains.join(', ')})`
                          : credential.label,
                    }))}
                    onChange={(value) => handleSelectCredential(String(value))}
                  />
                  <Button
                    size="small"
                    loading={verifying}
                    disabled={!selectedCredentialId || verifying || publishing}
                    onClick={() => void runVerify(selectedBotId, selectedCredentialId)}
                  >
                    {t(
                      locale,
                      verifying ? 'market.publish.verifying' : 'market.publish.verifyBtn',
                    )}
                  </Button>
                  <Button
                    size="small"
                    disabled={savingToken}
                    onClick={handleToggleAddToken}
                  >
                    {t(
                      locale,
                      showAddToken
                        ? 'market.publish.addTokenCancel'
                        : 'market.publish.addTokenBtn',
                    )}
                  </Button>
                </Space>
                {verifyResult?.valid ? (
                  <div style={{ marginTop: 8 }}>
                    <Tag color="green">
                      {t(locale, 'market.publish.verifiedAs', {
                        login: verifyResult.login ?? '',
                      })}
                    </Tag>
                  </div>
                ) : null}
                {verifyError ? (
                  <Alert
                    type="error"
                    showIcon
                    message={verifyError}
                    style={{ marginTop: 8 }}
                  />
                ) : null}
              </div>
            ) : (
              <Alert
                type="info"
                showIcon
                message={t(locale, 'market.publish.noCredentials')}
                description={t(locale, 'market.publish.vaultHint')}
                style={{ marginBottom: 8 }}
              />
            )}

            {showAddToken || !selectedBotHasCredentials ? (
              <div
                style={{
                  border: 'var(--ft-border-strong)',
                  background: 'var(--ft-bg-muted)',
                  borderRadius: 8,
                  padding: 12,
                  marginTop: 8,
                  marginBottom: 8,
                }}
              >
                <div
                  className="ft-market-detail-label"
                  style={{ fontWeight: 600, marginBottom: 6 }}
                >
                  {t(locale, 'market.publish.addTokenBtn')}
                </div>
                <div className="ft-market-direct-desc" style={{ marginBottom: 8 }}>
                  {t(locale, 'market.publish.tokenScopeHint')}
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Button
                    size="small"
                    icon={<LinkOutlined />}
                    onClick={() => void openExternalUrl('https://github.com/settings/tokens')}
                  >
                    {t(locale, 'market.publish.openTokensPage')}
                  </Button>
                </div>
                <div style={{ marginBottom: 8 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.tokenLabel')}
                  </div>
                  <Input
                    size="small"
                    value={newTokenLabel}
                    disabled={savingToken}
                    placeholder={t(locale, 'market.publish.tokenLabelPlaceholder')}
                    onChange={(e) => setNewTokenLabel(e.target.value)}
                  />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.tokenValue')}
                  </div>
                  <Input.Password
                    size="small"
                    value={newTokenSecret}
                    disabled={savingToken}
                    autoComplete="off"
                    placeholder={t(locale, 'market.publish.tokenValuePlaceholder')}
                    onChange={(e) => setNewTokenSecret(e.target.value)}
                  />
                </div>
                {saveTokenError ? (
                  <Alert
                    type="error"
                    showIcon
                    message={saveTokenError}
                    style={{ marginBottom: 8 }}
                  />
                ) : null}
                <Button
                  type="primary"
                  size="small"
                  loading={savingToken}
                  disabled={savingToken || !newTokenSecret.trim()}
                  onClick={() => void handleSaveToken()}
                >
                  {t(
                    locale,
                    savingToken
                      ? 'market.publish.savingToken'
                      : 'market.publish.saveTokenBtn',
                  )}
                </Button>
              </div>
            ) : null}
          </>
        )}

        {result === null ? (
          <>
            <div
              className="ft-market-detail-label"
              style={{ fontWeight: 600, marginTop: 16, marginBottom: 6 }}
            >
              {t(locale, 'market.publish.section.package')}
            </div>
            {candidatesError ? (
              <Alert
                type="error"
                showIcon
                message={candidatesError}
                style={{ marginBottom: 10 }}
              />
            ) : null}
            {candidatesLoading ? (
              <Spin size="small" />
            ) : candidates.length === 0 ? (
              <Alert
                type="info"
                showIcon
                message={t(locale, 'market.publish.candidatesEmpty')}
              />
            ) : (
              <>
                <div className="ft-market-direct-list" style={{ marginBottom: 10, maxHeight: 196, overflowY: 'auto', paddingRight: 4 }}>
                  {candidates.map((candidate) => (
                    <div
                      key={candidate.slug}
                      className="ft-market-direct-item"
                      role="button"
                      tabIndex={0}
                      style={{ cursor: publishing ? 'default' : 'pointer' }}
                      onClick={() => {
                        if (!publishing) handleSelectCandidate(candidate)
                      }}
                      onKeyDown={(e) => {
                        if (
                          !publishing &&
                          (e.key === 'Enter' || e.key === ' ')
                        ) {
                          e.preventDefault()
                          handleSelectCandidate(candidate)
                        }
                      }}
                    >
                      <Radio
                        checked={selectedSlug === candidate.slug}
                        disabled={publishing}
                        onChange={() => handleSelectCandidate(candidate)}
                      />
                      <div className="ft-market-direct-body">
                        <div className="ft-market-item-head">
                          <span className="ft-market-direct-name">
                            {candidate.name}
                            {candidate.nameEn && candidate.nameEn !== candidate.name
                              ? ` / ${candidate.nameEn}`
                              : ''}
                          </span>
                          {candidate.version ? <Tag>{`v${candidate.version}`}</Tag> : null}
                          {candidate.lastPublished ? (
                            <Tag color="blue">
                              {t(locale, 'market.publish.lastPublished', {
                                repo: candidate.lastPublished.repo,
                              })}
                            </Tag>
                          ) : null}
                        </div>
                        {selectedSlug === candidate.slug && candidate.slug !== candidate.name ? (
                          <div className="ft-skill-desc">{candidate.slug}</div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>

                <div style={{ marginBottom: 8 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.repoName')}
                  </div>
                  <Input
                    size="small"
                    value={repoName}
                    disabled={publishing}
                    placeholder={t(locale, 'market.publish.repoNamePlaceholder')}
                    onChange={(e) => {
                      repoNameEditedRef.current = true
                      invalidatePreview()
                      setRepoName(e.target.value)
                    }}
                  />
                  {selectedCandidate?.lastPublished ? (
                    <div className="ft-market-direct-desc">
                      {t(locale, 'market.publish.lastPublished', {
                        repo: selectedCandidate.lastPublished.repo,
                      })}
                    </div>
                  ) : null}
                </div>

                <div style={{ marginBottom: 8 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.description')}
                  </div>
                  <Input
                    size="small"
                    value={description}
                    disabled={publishing}
                    placeholder={t(locale, 'market.publish.descriptionPlaceholder')}
                    onChange={(e) => {
                      invalidatePreview()
                      setDescription(e.target.value)
                    }}
                  />
                </div>

                <div style={{ marginBottom: 8 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.license')}
                  </div>
                  <Select
                    size="small"
                    style={{ width: 200 }}
                    value={license}
                    disabled={publishing}
                    options={licenseOptions}
                    onChange={(value) => {
                      invalidatePreview()
                      setLicense(String(value))
                    }}
                  />
                </div>

                <div style={{ marginBottom: 8 }}>
                  <Checkbox
                    checked={generateReadme}
                    disabled={publishing}
                    onChange={(e) => {
                      invalidatePreview()
                      setGenerateReadme(e.target.checked)
                    }}
                  >
                    {t(locale, 'market.publish.generateReadme')}
                  </Checkbox>
                </div>

                <div style={{ marginBottom: 10 }}>
                  <div className="ft-market-detail-label">
                    {t(locale, 'market.publish.commitMessage')}
                  </div>
                  <Input
                    size="small"
                    value={commitMessage}
                    disabled={publishing}
                    placeholder={t(locale, 'market.publish.commitMessagePlaceholder', {
                      slug: selectedSlug,
                    })}
                    onChange={(e) => setCommitMessage(e.target.value)}
                  />
                </div>

                <Button
                  type="primary"
                  size="small"
                  loading={scanning}
                  disabled={!selectedSlug || !repoName.trim() || scanning || publishing}
                  onClick={() => void handleScanPreview()}
                >
                  {t(
                    locale,
                    scanning ? 'market.publish.scanning' : 'market.publish.scanBtn',
                  )}
                </Button>
              </>
            )}

            {previewError ? (
              <Alert
                type="error"
                showIcon
                message={previewError}
                style={{ marginTop: 10 }}
              />
            ) : null}

            {preview ? (
              <>
                <div
                  className="ft-market-detail-label"
                  style={{ fontWeight: 600, marginTop: 16, marginBottom: 6 }}
                >
                  {t(locale, 'market.publish.section.preview')}
                </div>
                <Space size={8} wrap style={{ marginBottom: 8 }}>
                  <Tag color="blue">{preview.topic}</Tag>
                  <Tag>
                    {t(locale, 'market.publish.totalSize', {
                      size: formatBytes(preview.totalBytes) || '0 B',
                    })}
                  </Tag>
                  <Tooltip title={preview.packageHash}>
                    <span>
                      {t(locale, 'market.publish.packageHash')}:{' '}
                      <code>{preview.packageHash.slice(0, 16)}</code>
                    </span>
                  </Tooltip>
                </Space>
                <div className="ft-market-detail-label">
                  {t(locale, 'market.publish.filesTitle', { count: preview.files.length })}
                </div>
                <div className="ft-market-findings" style={{ marginBottom: 8 }}>
                  {preview.files.map((file) => (
                    <div className="ft-market-finding" key={file.path}>
                      <div className="ft-market-finding-head">
                        <code className="ft-market-finding-kind">{file.path}</code>
                        <span>{formatBytes(file.size) || '0 B'}</span>
                      </div>
                    </div>
                  ))}
                </div>
                {preview.strippedFiles.length > 0 ? (
                  <Alert
                    type="info"
                    showIcon
                    message={t(locale, 'market.publish.strippedTitle')}
                    description={t(locale, 'market.publish.strippedDesc', {
                      files: preview.strippedFiles.join(', '),
                    })}
                    style={{ marginBottom: 8 }}
                  />
                ) : null}
                {preview.warnings.length > 0 ? (
                  <Alert
                    type="warning"
                    showIcon
                    message={t(locale, 'market.publish.warningsTitle', {
                      count: preview.warnings.length,
                    })}
                    description={
                      <div>
                        {preview.warnings.map((warning, index) => (
                          <div key={`publish-warning-${index}`}>
                            <Tag>{warning.code}</Tag>
                            <code>
                              {warning.line === undefined
                                ? warning.file
                                : `${warning.file}:${warning.line}`}
                            </code>{' '}
                            {warning.detail}
                          </div>
                        ))}
                      </div>
                    }
                    style={{ marginBottom: 8 }}
                  />
                ) : null}
                {!preview.passed ? (
                  <Alert
                    type="error"
                    showIcon
                    message={t(locale, 'market.publish.failedTitle')}
                    description={
                      <div>
                        {preview.blockedFindings.map((finding, index) => (
                          <div key={`publish-blocked-${index}`}>
                            <Tag color="red">{finding.code}</Tag>
                            <code>
                              {finding.line === undefined
                                ? finding.file
                                : `${finding.file}:${finding.line}`}
                            </code>{' '}
                            {finding.detail}
                          </div>
                        ))}
                      </div>
                    }
                    style={{ marginBottom: 8 }}
                  />
                ) : (
                  <>
                    <Alert
                      type="info"
                      showIcon
                      message={t(locale, 'market.publish.cleanNotice')}
                      style={{ marginBottom: 8 }}
                    />
                    <div style={{ marginBottom: 10 }}>
                      <Checkbox
                        checked={confirmedPublic}
                        disabled={publishing}
                        onChange={(e) => setConfirmedPublic(e.target.checked)}
                      >
                        {t(locale, 'market.publish.confirmCheckbox')}
                      </Checkbox>
                    </div>
                  </>
                )}
                {publishError ? (
                  <Alert
                    type="error"
                    showIcon
                    message={publishError}
                    style={{ marginBottom: 8 }}
                  />
                ) : null}
                <Button
                  type="primary"
                  icon={<CloudUploadOutlined />}
                  disabled={
                    !Boolean(
                      selectedBotId &&
                        selectedCredentialId &&
                        preview.passed &&
                        confirmedPublic &&
                        !publishing,
                    )
                  }
                  loading={publishing}
                  onClick={() => void handlePublish()}
                >
                  {t(
                    locale,
                    publishing ? 'market.publish.publishing' : 'market.publish.publishBtn',
                  )}
                </Button>
              </>
            ) : null}
          </>
        ) : null}

        {result ? (
          <>
            <div
              className="ft-market-detail-label"
              style={{ fontWeight: 600, marginTop: 16, marginBottom: 6 }}
            >
              {t(locale, 'market.publish.section.result')}
            </div>
            <Alert
              type="success"
              showIcon
              message={t(locale, 'market.publish.resultTitle')}
              style={{ marginBottom: 8 }}
            />
            <div className="ft-market-detail-row" style={{ marginBottom: 4 }}>
              <Tag icon={<GithubOutlined />}>{result.repo}</Tag>
              <Tag color="blue">{result.topic}</Tag>
              <Tag>{result.commitSha.slice(0, 8)}</Tag>
            </div>
            <div className="ft-market-detail-row">
              {t(locale, 'market.publish.resultRepo', { repo: result.repo })}
            </div>
            <div className="ft-market-detail-row">
              {t(locale, 'market.publish.resultCommit', {
                sha: result.commitSha.slice(0, 8),
              })}
            </div>
            <div className="ft-market-detail-row">
              {t(locale, 'market.publish.resultTopic', { topic: result.topic })}
            </div>
            <Space size={8} wrap style={{ marginTop: 10, marginBottom: 8 }}>
              <Button
                type="primary"
                size="small"
                icon={<GithubOutlined />}
                onClick={() => void openExternalUrl(result.repoUrl)}
              >
                {t(locale, 'market.publish.openRepo')}
              </Button>
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => void copyText('url', result.repoUrl)}
              >
                {t(
                  locale,
                  copied === 'url' ? 'market.publish.copied' : 'market.publish.copyUrl',
                )}
              </Button>
            </Space>
            <div className="ft-market-direct-desc">
              {t(locale, 'market.publish.indexNote')}
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  )
}
