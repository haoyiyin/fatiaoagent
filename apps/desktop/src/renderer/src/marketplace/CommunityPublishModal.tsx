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
  type MarketGitHubAuthStatus,
  type MarketGitHubDevicePoll,
  type MarketGitHubDeviceStart,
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

type CopyTarget = 'code' | 'url' | null

export default function CommunityPublishModal({
  open,
  kind,
  onClose,
  onPublished,
}: {
  open: boolean
  kind: MarketKind
  onClose: () => void
  onPublished?: () => void
}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repoNameEditedRef = useRef(false)

  const [auth, setAuth] = useState<MarketGitHubAuthStatus | null>(null)
  const [authLoading, setAuthLoading] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [clientId, setClientId] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)

  const [device, setDevice] = useState<MarketGitHubDeviceStart | null>(null)
  const [deviceClientId, setDeviceClientId] = useState<string | undefined>(undefined)
  const [deviceExpiresAt, setDeviceExpiresAt] = useState(0)
  const [nowTick, setNowTick] = useState(0)
  const [deviceError, setDeviceError] = useState<string | null>(null)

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
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const clearPollTimer = () => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }

  const invalidatePreview = () => {
    setPreview(null)
    setConfirmedPublic(false)
    setPublishError(null)
  }

  // Load auth status + publishable candidates when the modal opens (or kind changes).
  useEffect(() => {
    if (!open) return
    const runId = ++loadSeqRef.current
    let cancelled = false
    clearPollTimer()
    setAuth(null)
    setAuthLoading(true)
    setAuthError(null)
    setActionError(null)
    setClientId('')
    setConnecting(false)
    setDisconnecting(false)
    setDevice(null)
    setDeviceClientId(undefined)
    setDeviceExpiresAt(0)
    setNowTick(0)
    setDeviceError(null)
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
    setPublishing(false)
    setPublishError(null)
    setResult(null)
    setCopied(null)
    repoNameEditedRef.current = false

    void (async () => {
      const authPromise = api().market.githubAuthStatus()
      const candidatesPromise = api().market.publishCandidates({ kind })
      try {
        const [authRes, candidatesRes] = await Promise.all([authPromise, candidatesPromise])
        if (cancelled || !aliveRef.current || runId !== loadSeqRef.current) return
        const authValue = unwrap<MarketGitHubAuthStatus>(authRes)
        if (authValue) {
          setAuth(authValue)
          setAuthError(null)
        } else {
          setAuthError(
            describeFailure(ipcError(authRes), t(locale, 'market.publish.authStatusError')),
          )
        }
        setAuthLoading(false)
        const list = extractCandidates(unwrap<unknown>(candidatesRes))
        if (list) {
          setCandidates(list)
          setCandidatesError(null)
          if (list.length > 0) {
            const first = list[0]
            setSelectedSlug(first.slug)
            const previous = first.lastPublished?.repo?.split('/')[1]
            setRepoName(previous || `fatiao-${kind}-${first.slug}`)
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
        setAuthLoading(false)
        setCandidatesLoading(false)
        setAuthError(t(locale, 'market.publish.authStatusError'))
        setCandidatesError(t(locale, 'market.publish.candidatesError'))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [open, kind])

  // Poll GitHub Device Flow while a device authorization is pending.
  useEffect(() => {
    if (!open || !device) return
    let cancelled = false
    let intervalSec = Math.max(1, Number(device.interval) || 5)
    const schemeClientId = deviceClientId

    const schedule = () => {
      clearPollTimer()
      pollTimerRef.current = setTimeout(() => {
        void (async () => {
          if (cancelled || !aliveRef.current) return
          try {
            const res = await api().market.githubDevicePoll({
              deviceCode: device.deviceCode,
              ...(schemeClientId ? { clientId: schemeClientId } : {}),
            })
            if (cancelled || !aliveRef.current) return
            const value = unwrap<MarketGitHubDevicePoll>(res)
            if (!value) {
              setDeviceError(
                describeFailure(
                  ipcError(res),
                  t(locale, 'market.publish.devicePollError'),
                ),
              )
              setDevice(null)
              return
            }
            if (value.status === 'authorized') {
              setDevice(null)
              if (value.auth) {
                setAuth(value.auth)
              } else {
                try {
                  const statusRes = await api().market.githubAuthStatus()
                  if (!cancelled && aliveRef.current) {
                    const next = unwrap<MarketGitHubAuthStatus>(statusRes)
                    if (next) setAuth(next)
                  }
                } catch {
                  // Auth poll succeeded; a status refresh failure is non-fatal.
                }
              }
              return
            }
            if (value.status === 'expired' || value.status === 'denied') {
              setDeviceError(
                t(
                  locale,
                  value.status === 'expired'
                    ? 'market.publish.deviceExpired'
                    : 'market.publish.deviceDenied',
                ),
              )
              setDevice(null)
              return
            }
            if (value.status === 'slow_down') {
              const next = Number(value.interval)
              intervalSec = Number.isFinite(next) && next > intervalSec ? next : intervalSec + 5
            } else if (typeof value.interval === 'number' && value.interval > 0) {
              intervalSec = value.interval
            }
            schedule()
          } catch {
            if (cancelled || !aliveRef.current) return
            setDeviceError(t(locale, 'market.publish.devicePollError'))
            setDevice(null)
          }
        })()
      }, intervalSec * 1000)
    }

    schedule()
    return () => {
      cancelled = true
      clearPollTimer()
    }
  }, [open, device, deviceClientId])

  // 1-second ticker for the device-code countdown.
  useEffect(() => {
    if (!open || !device) return
    setNowTick(Date.now())
    const id = setInterval(() => {
      if (aliveRef.current) setNowTick(Date.now())
    }, 1000)
    return () => clearInterval(id)
  }, [open, device])

  const copyText = async (target: CopyTarget, value: string) => {
    if (!value) return
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) return
      await navigator.clipboard.writeText(value)
      if (!aliveRef.current) return
      setCopied(target)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (aliveRef.current) setCopied(null)
      }, 2000)
    } catch {
      // Clipboard failures are non-fatal; the value stays visible/selectable.
    }
  }

  const openExternalUrl = async (url: string) => {
    try {
      const res = await api().marketOpenExternal({ url })
      if (!aliveRef.current) return
      if (ipcFailed(res)) {
        setActionError(
          describeFailure(ipcError(res), t(locale, 'market.openExternalFailed')),
        )
      }
    } catch {
      if (aliveRef.current) setActionError(t(locale, 'market.openExternalFailed'))
    }
  }

  const handleConnect = async () => {
    if (connecting) return
    setConnecting(true)
    setDeviceError(null)
    setActionError(null)
    try {
      const trimmed = clientId.trim()
      const res = await api().market.githubDeviceStart(
        trimmed ? { clientId: trimmed } : undefined,
      )
      if (!aliveRef.current) return
      const value = unwrap<MarketGitHubDeviceStart>(res)
      if (!value) {
        setDeviceError(
          describeFailure(ipcError(res), t(locale, 'market.publish.deviceError')),
        )
        return
      }
      setDeviceClientId(trimmed || undefined)
      setDeviceExpiresAt(Date.now() + Math.max(1, Number(value.expiresIn) || 900) * 1000)
      setDevice(value)
    } catch {
      if (aliveRef.current) setDeviceError(t(locale, 'market.publish.deviceError'))
    } finally {
      if (aliveRef.current) setConnecting(false)
    }
  }

  const cancelDeviceFlow = () => {
    clearPollTimer()
    setDevice(null)
    setDeviceError(null)
  }

  const handleDisconnect = async () => {
    if (disconnecting) return
    setDisconnecting(true)
    setActionError(null)
    setAuthError(null)
    try {
      const res = await api().market.githubDisconnect()
      if (!aliveRef.current) return
      if (ipcFailed(res)) {
        setAuthError(
          describeFailure(ipcError(res), t(locale, 'market.publish.disconnectError')),
        )
        return
      }
      cancelDeviceFlow()
      setAuth((current) => ({
        connected: false,
        clientIdConfigured: current?.clientIdConfigured ?? false,
        ...(current?.effectiveClientId !== undefined
          ? { effectiveClientId: current.effectiveClientId }
          : {}),
      }))
    } catch {
      if (aliveRef.current) setAuthError(t(locale, 'market.publish.disconnectError'))
    } finally {
      if (aliveRef.current) setDisconnecting(false)
    }
  }

  const handleSelectCandidate = (candidate: MarketPublishCandidate) => {
    setSelectedSlug(candidate.slug)
    invalidatePreview()
    setPreviewError(null)
    setResult(null)
    repoNameEditedRef.current = false
    const previous = candidate.lastPublished?.repo?.split('/')[1]
    setRepoName(previous || `fatiao-${kind}-${candidate.slug}`)
    setDescription(pickItemDescription(candidate, locale) || candidate.description || '')
  }

  const handleScanPreview = async () => {
    if (!selectedSlug || !repoName.trim() || scanning) return
    setScanning(true)
    setPreviewError(null)
    setPublishError(null)
    try {
      const res = await api().market.previewPublish({
        kind,
        slug: selectedSlug,
        ...(repoName.trim() ? { repoName: repoName.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(license === 'none' ? {} : { license }),
        generateReadme,
      })
      if (!aliveRef.current) return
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
      if (!repoNameEditedRef.current && value.suggestedRepoName) {
        setRepoName(value.suggestedRepoName)
      }
    } catch {
      if (aliveRef.current) {
        setPreview(null)
        setConfirmedPublic(false)
        setPreviewError(t(locale, 'market.publish.previewError'))
      }
    } finally {
      if (aliveRef.current) setScanning(false)
    }
  }

  const handlePublish = async () => {
    if (!preview || !preview.passed || !auth?.connected || !confirmedPublic || publishing) return
    setPublishing(true)
    setPublishError(null)
    setActionError(null)
    try {
      const res = await api().market.publish({
        kind,
        slug: preview.slug,
        repoName: repoName.trim(),
        description: description.trim() || undefined,
        license: license === 'none' ? undefined : license,
        commitMessage: commitMessage.trim() || undefined,
        generateReadme,
        confirmHash: preview.packageHash,
        confirmed: true,
      })
      if (!aliveRef.current) return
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
      if (aliveRef.current) setPublishError(t(locale, 'market.publish.publishError'))
    } finally {
      if (aliveRef.current) setPublishing(false)
    }
  }

  const handleClose = () => {
    loadSeqRef.current += 1
    clearPollTimer()
    setDevice(null)
    onClose()
  }

  const remainingSec = device
    ? Math.max(0, Math.ceil((deviceExpiresAt - (nowTick || Date.now())) / 1000))
    : 0
  const countdownLabel = `${String(Math.floor(remainingSec / 60)).padStart(2, '0')}:${String(
    remainingSec % 60,
  ).padStart(2, '0')}`

  const licenseOptions = LICENSES.map((value) => ({
    value,
    label: value === 'none' ? t(locale, 'market.publish.licenseNone') : value,
  }))

  const selectedCandidate = candidates.find((candidate) => candidate.slug === selectedSlug)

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
        {authError ? (
          <Alert
            type="error"
            showIcon
            message={authError}
            style={{ marginBottom: 10 }}
          />
        ) : null}
        {authLoading ? (
          <Spin size="small" />
        ) : auth?.connected ? (
          <Space size={8} wrap>
            <Tag color="green">
              {t(locale, 'market.publish.connectedAs', { login: auth.login ?? '' })}
            </Tag>
            <Button
              size="small"
              loading={disconnecting}
              onClick={() => void handleDisconnect()}
            >
              {t(
                locale,
                disconnecting ? 'market.publish.disconnecting' : 'market.publish.disconnect',
              )}
            </Button>
          </Space>
        ) : auth ? (
          <div>
            {!auth.clientIdConfigured ? (
              <div style={{ marginBottom: 8 }}>
                <div className="ft-market-detail-label">
                  {t(locale, 'market.publish.clientIdLabel')}
                </div>
                <Input
                  size="small"
                  value={clientId}
                  placeholder={t(locale, 'market.publish.clientIdPlaceholder')}
                  disabled={connecting || device !== null}
                  onChange={(e) => setClientId(e.target.value)}
                />
                <div className="ft-market-direct-desc">
                  {t(locale, 'market.publish.clientIdHint')}
                </div>
              </div>
            ) : null}
            <Button
              type="primary"
              size="small"
              loading={connecting}
              disabled={connecting || device !== null}
              onClick={() => void handleConnect()}
            >
              {t(
                locale,
                connecting ? 'market.publish.connecting' : 'market.publish.connectBtn',
              )}
            </Button>
          </div>
        ) : null}

        {deviceError ? (
          <Alert
            type="error"
            showIcon
            message={deviceError}
            style={{ marginTop: 10 }}
          />
        ) : null}

        {device ? (
          <div style={{ marginTop: 10 }}>
            <Alert
              type="info"
              showIcon
              message={t(locale, 'market.publish.deviceTitle')}
              description={t(locale, 'market.publish.deviceInstruction')}
            />
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
                marginTop: 8,
              }}
            >
              <code
                className="ft-market-finding-code"
                style={{ fontSize: 20, letterSpacing: 2, padding: '2px 8px' }}
              >
                {device.userCode}
              </code>
              <Button size="small" onClick={() => void copyText('code', device.userCode)}>
                {t(
                  locale,
                  copied === 'code' ? 'market.publish.copied' : 'market.publish.deviceCopyCode',
                )}
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<LinkOutlined />}
                onClick={() => void openExternalUrl(device.verificationUri)}
              >
                {t(locale, 'market.publish.deviceOpenPage')}
              </Button>
              <Button size="small" onClick={cancelDeviceFlow}>
                {t(locale, 'market.publish.deviceCancel')}
              </Button>
            </div>
            <div style={{ marginTop: 8 }}>
              <Space size={8} wrap>
                <Spin size="small" />
                <span>{t(locale, 'market.publish.deviceWaiting')}</span>
                <span>
                  {t(locale, 'market.publish.deviceExpiresIn', { time: countdownLabel })}
                </span>
              </Space>
            </div>
          </div>
        ) : null}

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
                    !auth?.connected || !preview.passed || !confirmedPublic || publishing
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
