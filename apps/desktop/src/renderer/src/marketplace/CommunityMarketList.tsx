import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  App,
  Button,
  Drawer,
  Empty,
  Input,
  List,
  Modal,
  Segmented,
  Space,
  Spin,
  Tag,
  Tooltip,
} from 'antd'
import { GithubOutlined, ReloadOutlined, StarOutlined } from '@ant-design/icons'
import { Markdown } from '../chat/Markdown'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'
import { ListPager, ListSearch, useListQuery } from '../skills/ListControls'
import {
  formatBytes,
  pickItemDescription,
  pickItemDisplay,
  repoUrl,
  type MarketDirectCandidate,
  type MarketInspectRepoResponse,
  type MarketInstallResponse,
  type MarketItemView,
  type MarketKind,
  type MarketListResponse,
  type MarketReadmeResponse,
  type MarketSafetyReport,
  type MarketUninstallResponse,
} from './marketTypes'

const api = (): Window['api'] => (window as unknown as Window).api

/** Unwrap the envelope, tolerating a bare payload (older/partial host builds). */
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

/** Pull the structured error out of a failed IPC envelope without losing main's reason. */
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

/** Shelf filter: everything, only Fatiao-published items, only GitHub items. */
type MarketFilter = 'all' | 'official' | 'community'

/** What the row is currently doing (one operation per page, like WorkshopList). */
type BusyState = { id: string; action: 'install' | 'update' | 'uninstall' } | null

/** Payload handed up to the Market page after a successful install/uninstall. */
export type MarketItemChanged = {
  kind: MarketKind
  slug: string
  botId?: string
  pluginsChanged?: boolean
}

/** The install arguments main mirrors back inside a `needs_confirm` verdict. */
type InstallArgs = {
  itemId?: string
  kind?: MarketKind
  directItem?: unknown
  reinstall?: boolean
  confirmed?: boolean
  confirmHash?: string
}

type InstallTarget = {
  id: string
  kind: MarketKind
  slug: string
  name: string
  repo?: string
  url?: string
}

type PendingConfirm = {
  args: InstallArgs
  target: InstallTarget
  scan: MarketSafetyReport
  repo?: string
  url?: string
  repoUrl?: string
}

/** Row kind → the tab label already shipped for it (no duplicated kind copy). */
const KIND_TAB_KEY: Record<MarketKind, string> = {
  skill: 'marketplace.tab.skills',
  plugin: 'marketplace.tab.plugins',
  bot: 'marketplace.tab.bots',
}

/** Searchable fields for the toolbar: names, descriptions, slug, author, repo. */
function marketFields(item: MarketItemView): Array<string | undefined> {
  return [
    item.name,
    item.nameEn,
    item.description,
    item.descriptionEn,
    item.slug,
    item.author,
    item.repo,
  ]
}

/**
 * CommunityMarketList — the Community Market shelf (skills / plugins / bots) that
 * the Market page shows when the Steam Workshop is not the selected source.
 *
 * why: the Workshop shelf is Steam-only, so a user with Steam off had no place to
 *      install anything. This shelf is reachable ALWAYS, reads GitHub + the
 *      scheduled official index through `marketList`, and keeps the two safety
 *      contracts that make installing someone else's pack acceptable:
 *        - a third-party package is installed only through the controlled
 *          modal that renders main's static-scan report (never a silent
 *          install, never a side-effect modal helper);
 *        - every external link goes through `marketOpenExternal` so the shell
 *          allowlist in main — not the renderer — decides what may open.
 *      Both dialogs are controlled antd modals opened by state, so Escape / focus
 *      come from antd instead of a hand-rolled document keydown listener.
 */
export default function CommunityMarketList({
  kind,
  refreshKey,
  directModalOpen = false,
  onCloseDirectModal,
  onInstalled,
}: {
  kind: MarketKind
  refreshKey?: number
  directModalOpen?: boolean
  onCloseDirectModal?: () => void
  onInstalled?: (changed: MarketItemChanged) => void
}): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings

  const [items, setItems] = useState<MarketItemView[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [offlineFallback, setOfflineFallback] = useState(false)
  const [warning, setWarning] = useState<string | undefined>(undefined)
  const [filter, setFilter] = useState<MarketFilter>('all')
  const [busy, setBusy] = useState<BusyState>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const [detail, setDetail] = useState<MarketItemView | null>(null)
  const [readme, setReadme] = useState<MarketReadmeResponse | null>(null)
  const [readmeLoading, setReadmeLoading] = useState(false)
  const [readmeFailed, setReadmeFailed] = useState(false)

  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)

  const [directInput, setDirectInput] = useState('')
  const [directLoading, setDirectLoading] = useState(false)
  const [directError, setDirectError] = useState('')
  const [directResult, setDirectResult] = useState<MarketInspectRepoResponse | null>(null)

  const loadSeqRef = useRef(0)
  const readmeSeqRef = useRef(0)

  const load = useCallback(
    async (force: boolean): Promise<void> => {
      const seq = ++loadSeqRef.current
      setLoading(true)
      try {
        const res = await api().marketList({ kind, ...(force ? { forceRefresh: true } : {}) })
        if (seq !== loadSeqRef.current) return
        const value = unwrap<MarketListResponse>(res)
        if (!value) {
          setLoadError(true)
          setItems([])
          return
        }
        setLoadError(false)
        setItems(Array.isArray(value.items) ? value.items : [])
        setOfflineFallback(value.offlineFallback === true)
        setWarning(typeof value.warning === 'string' && value.warning !== '' ? value.warning : undefined)
      } catch {
        if (seq !== loadSeqRef.current) return
        setLoadError(true)
        setItems([])
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [kind],
  )

  useEffect(() => {
    void load(false)
  }, [load, refreshKey])

  useEffect(() => {
    readmeSeqRef.current += 1
    setDetail(null)
    setReadme(null)
    setReadmeFailed(false)
    setReadmeLoading(false)
  }, [kind])

  const openExternal = useCallback(
    async (url: string | undefined): Promise<void> => {
      const target = (url ?? '').trim()
      if (!target) return
      try {
        const res = await api().marketOpenExternal({ url: target })
        if (ipcFailed(res)) msg.error(t(locale, 'market.openExternalFailed'))
      } catch {
        msg.error(t(locale, 'market.openExternalFailed'))
      }
    },
    [locale, msg],
  )

  const markInstalled = useCallback((target: InstallTarget, version?: string): void => {
    setItems((rows) =>
      rows.map((row) =>
        row.id === target.id
          ? {
              ...row,
              installed: true,
              updateAvailable: false,
              installedVersion: version ?? row.version,
            }
          : row,
      ),
    )
  }, [])

  const finishInstall = useCallback(
    (
      target: InstallTarget,
      isUpdate: boolean,
      value: Extract<MarketInstallResponse, { status: 'installed' | 'already_installed' }>,
      directItem: boolean,
    ): void => {
      markInstalled(target)
      msg.success(
        t(locale, isUpdate ? 'market.updateSuccess' : 'market.installSuccess', { name: target.name }),
      )
      onInstalled?.({
        kind: value.kind ?? target.kind,
        slug: value.slug ?? target.slug,
        botId: value.botId,
        pluginsChanged: value.pluginsChanged,
      })
      if (directItem) onCloseDirectModal?.()
      void load(false)
    },
    [load, locale, markInstalled, msg, onCloseDirectModal, onInstalled],
  )

  const runInstall = useCallback(
    async (args: InstallArgs, target: InstallTarget): Promise<void> => {
      const isUpdate = args.reinstall === true
      setBusy({ id: target.id, action: isUpdate ? 'update' : 'install' })
      try {
        const res = await api().marketInstall(args)
        const value = unwrap<MarketInstallResponse>(res)
        if (!value) {
          const err = ipcError(res)
          msg.error(
            err?.message
              ? `${t(locale, 'market.installError')}: ${err.message}`
              : t(locale, 'market.installError'),
          )
          return
        }
        if (value.status === 'needs_confirm') {
          // Community package: main hands back the static-scan verdict and does
          // NOT touch disk until the user confirms against this exact hash.
          const repo = value.repo ?? target.repo
          const url = value.url ?? target.url
          const link = repoUrl(value.url ?? value.repo) ?? repoUrl(target.url ?? target.repo)
          setPendingConfirm({
            args,
            target,
            scan: value.scan,
            ...(repo ? { repo } : {}),
            ...(url ? { url } : {}),
            ...(link ? { repoUrl: link } : {}),
          })
          return
        }
        finishInstall(target, isUpdate, value, Boolean(args.directItem))
      } catch {
        msg.error(t(locale, 'market.installError'))
      } finally {
        setBusy(null)
      }
    },
    [finishInstall, locale, msg],
  )

  const handleInstall = useCallback(
    (item: MarketItemView, update: boolean): void => {
      void runInstall(
        {
          itemId: item.id,
          kind: item.kind,
          ...(update ? { reinstall: true } : {}),
        },
        {
          id: item.id,
          kind: item.kind,
          slug: item.slug,
          name: pickItemDisplay(item, locale),
          ...(item.repo ? { repo: item.repo } : {}),
          ...(item.url ? { url: item.url } : {}),
        },
      )
    },
    [locale, runInstall],
  )

  const handleUninstall = useCallback(
    async (item: MarketItemView): Promise<void> => {
      const target: InstallTarget = {
        id: item.id,
        kind: item.kind,
        slug: item.slug,
        name: pickItemDisplay(item, locale),
        ...(item.repo ? { repo: item.repo } : {}),
        ...(item.url ? { url: item.url } : {}),
      }
      setBusy({ id: item.id, action: 'uninstall' })
      try {
        const res = await api().marketUninstall({
          itemId: item.id,
          kind: item.kind,
          slug: item.slug,
        })
        const value = unwrap<MarketUninstallResponse>(res)
        if (!value || value.status !== 'uninstalled') {
          const err = ipcError(res)
          msg.error(
            err?.message
              ? `${t(locale, 'market.uninstallError')}: ${err.message}`
              : t(locale, 'market.uninstallError'),
          )
          return
        }
        if (value.preservedBot === true) {
          msg.info(t(locale, 'market.botUninstalled'))
        } else {
          msg.success(t(locale, 'market.uninstallSuccess', { name: target.name }))
        }
        setItems((rows) =>
          rows.map((row) =>
            row.id === item.id
              ? { ...row, installed: false, updateAvailable: false, installedVersion: undefined }
              : row,
          ),
        )
        // A removed plugin/skill changes what the host renders, so the page still
        // needs the same refresh + plugin-UI reload an install asks for.
        onInstalled?.({
          kind: target.kind,
          slug: target.slug,
          pluginsChanged: target.kind === 'plugin' ? true : undefined,
        })
        void load(false)
      } catch {
        msg.error(t(locale, 'market.uninstallError'))
      } finally {
        setBusy(null)
      }
    },
    [load, locale, msg, onInstalled],
  )

  const openDetail = useCallback(
    async (item: MarketItemView): Promise<void> => {
      const seq = ++readmeSeqRef.current
      setDetail(item)
      setReadme(null)
      setReadmeFailed(false)
      setReadmeLoading(true)
      try {
        const res = await api().marketReadme({
          id: item.id,
          kind: item.kind,
          slug: item.slug,
          official: item.official,
          ...(item.repo ? { repo: item.repo } : {}),
          ...(item.subpath ? { subpath: item.subpath } : {}),
          ...(item.commitSha ? { commitSha: item.commitSha } : {}),
        })
        if (seq !== readmeSeqRef.current) return
        const value = unwrap<MarketReadmeResponse>(res)
        if (!value || typeof value.markdown !== 'string' || value.markdown.trim() === '') {
          setReadmeFailed(true)
        } else {
          setReadme(value)
        }
      } catch {
        if (seq !== readmeSeqRef.current) return
        setReadmeFailed(true)
      } finally {
        if (seq === readmeSeqRef.current) setReadmeLoading(false)
      }
    },
    [],
  )

  const confirmPending = useCallback(async (): Promise<void> => {
    const pending = pendingConfirm
    if (!pending) return
    setPendingConfirm(null)
    setConfirmBusy(true)
    try {
      await runInstall(
        { ...pending.args, confirmed: true, confirmHash: pending.scan.packageHash },
        pending.target,
      )
    } finally {
      setConfirmBusy(false)
    }
  }, [pendingConfirm, runInstall])

  const inspectRepo = useCallback(async (): Promise<void> => {
    const input = directInput.trim()
    if (!input) return
    setDirectLoading(true)
    setDirectError('')
    setDirectResult(null)
    try {
      const res = await api().marketInspectRepo({ input })
      const value = unwrap<MarketInspectRepoResponse>(res)
      if (!value) {
        const err = ipcError(res)
        if (err?.fatiaoCode === 'E_MARKET_NO_PACKAGE') {
          setDirectError(t(locale, 'market.direct.noPackages'))
        } else if (err?.message) {
          setDirectError(`${t(locale, 'market.direct.inspectError')}: ${err.message}`)
        } else {
          setDirectError(t(locale, 'market.direct.inspectError'))
        }
        return
      }
      setDirectResult({ ...value, items: Array.isArray(value.items) ? value.items : [] })
    } catch {
      setDirectError(t(locale, 'market.direct.inspectError'))
    } finally {
      setDirectLoading(false)
    }
  }, [directInput, locale])

  const closeDirectModal = useCallback((): void => {
    onCloseDirectModal?.()
  }, [onCloseDirectModal])

  const installDirect = useCallback(
    (candidate: MarketDirectCandidate): void => {
      void runInstall(
        { directItem: candidate },
        {
          id: candidate.id,
          kind: candidate.kind,
          slug: candidate.slug,
          name: pickItemDisplay(candidate, locale),
          ...(candidate.repo ? { repo: candidate.repo } : {}),
          ...(candidate.url ? { url: candidate.url } : {}),
        },
      )
    },
    [locale, runInstall],
  )

  const activeDetail = useMemo(
    () => (detail ? (items.find((row) => row.id === detail.id) ?? detail) : null),
    [detail, items],
  )

  const visibleItems = useMemo(
    () =>
      items.filter((item) => {
        if (filter === 'official') return item.official
        if (filter === 'community') return !item.official
        return true
      }),
    [items, filter],
  )

  const { query, setQuery, page, setPage, pageItems, filtered, total } = useListQuery(
    visibleItems,
    '',
    marketFields,
  )

  const busyKey = (id: string): string | null => {
    if (busy === null || busy.id !== id) return null
    if (busy.action === 'uninstall') return 'market.action.uninstalling'
    if (busy.action === 'update') return 'market.action.updating'
    return 'workshop.installing'
  }

  const rowActions = (item: MarketItemView): ReactNode[] => {
    const busyLabel = busyKey(item.id)
    if (busyLabel) {
      return [
        <Button key="busy" size="small" disabled>
          {t(locale, busyLabel)}
        </Button>,
      ]
    }
    if (!item.platformSupported) {
      return [
        <Button key="unsupported" size="small" disabled>
          {t(locale, 'market.action.unsupported')}
        </Button>,
      ]
    }
    if (item.installed) {
      const actions: ReactNode[] = [
        <Button key="details" size="small" onClick={() => void openDetail(item)}>
          {t(locale, 'market.action.details')}
        </Button>,
      ]
      if (item.updateAvailable) {
        actions.push(
          <Button key="update" size="small" type="primary" onClick={() => handleInstall(item, true)}>
            {t(locale, 'market.action.update')}
          </Button>,
        )
      }
      actions.push(
        <Tag key="installed" color="green" style={{ marginInlineEnd: 0 }}>
          {t(locale, 'workshop.installed')}
        </Tag>,
        <Button key="uninstall" danger size="small" onClick={() => void handleUninstall(item)}>
          {t(locale, 'market.action.uninstall')}
        </Button>,
      )
      return actions
    }
    return [
      <Button key="details" size="small" onClick={() => void openDetail(item)}>
        {t(locale, 'market.action.details')}
      </Button>,
      <Button key="install" size="small" type="primary" onClick={() => handleInstall(item, false)}>
        {t(locale, 'workshop.install')}
      </Button>,
    ]
  }

  const renderRow = (item: MarketItemView): JSX.Element => {
    const title = pickItemDisplay(item, locale)
    const description = pickItemDescription(item, locale)
    const size = formatBytes(item.artifactSize)
    const link = repoUrl(item.url ?? item.repo)
    const repoLabel = item.repo || item.url || ''
    return (
      <List.Item actions={rowActions(item)}>
        <List.Item.Meta
          title={
            <div className="ft-market-item-head">
              <button
                type="button"
                className="ft-market-item-title"
                title={title}
                onClick={() => void openDetail(item)}
              >
                {title}
              </button>
              {item.official ? (
                <Tag color="blue">{t(locale, 'market.badge.official')}</Tag>
              ) : (
                <>
                  <Tag>{t(locale, 'market.badge.community')}</Tag>
                  {typeof item.stars === 'number' ? (
                    <Tag icon={<StarOutlined />}>{item.stars}</Tag>
                  ) : null}
                </>
              )}
              <Tag>{`v${item.version}`}</Tag>
              {size ? <Tag>{size}</Tag> : null}
              {item.platformSupported ? null : (
                <Tag>{t(locale, 'market.badge.unsupportedPlatform')}</Tag>
              )}
              {item.installed && item.updateAvailable ? (
                <Tag color="gold">{t(locale, 'market.badge.updateAvailable')}</Tag>
              ) : null}
            </div>
          }
          description={
            <>
              <span className="ft-skill-desc" title={description || item.slug}>
                {description || item.slug}
              </span>
              {link ? (
                <Button
                  className="ft-market-repo-link"
                  type="link"
                  size="small"
                  icon={<GithubOutlined />}
                  title={t(locale, 'market.action.openRepo')}
                  onClick={() => void openExternal(link)}
                >
                  {repoLabel}
                </Button>
              ) : null}
            </>
          }
        />
      </List.Item>
    )
  }

  const scan = pendingConfirm?.scan
  const confirmRepoLink = pendingConfirm
    ? (pendingConfirm.repoUrl ??
      repoUrl(pendingConfirm.url ?? pendingConfirm.repo) ??
      repoUrl(pendingConfirm.target.url ?? pendingConfirm.target.repo))
    : undefined
  const activeDetailBusy = activeDetail ? busyKey(activeDetail.id) : null

  return (
    <div className="ft-market-community">
      {offlineFallback ? (
        <Alert
          type="info"
          showIcon
          message={t(locale, 'market.offlineNotice')}
          style={{ marginBottom: 10 }}
        />
      ) : null}
      {warning ? (
        <Alert type="warning" showIcon message={warning} style={{ marginBottom: 10 }} />
      ) : null}
      <div className="ft-market-toolbar">
        <ListSearch value={query} onChange={setQuery} locale={locale} />
        <Segmented
          size="small"
          value={filter}
          onChange={(v) => setFilter(v as MarketFilter)}
          options={[
            { label: t(locale, 'market.filter.all'), value: 'all' },
            { label: t(locale, 'market.filter.official'), value: 'official' },
            { label: t(locale, 'market.filter.community'), value: 'community' },
          ]}
        />
        <Tooltip title={t(locale, 'market.refresh')}>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            aria-label={t(locale, 'market.refresh')}
            onClick={() => void load(true)}
          />
        </Tooltip>
      </div>
      {loadError ? (
        <Empty description={t(locale, 'market.loadError')} style={{ marginTop: 12 }} />
      ) : items.length === 0 && !loading ? (
        <Empty description={t(locale, 'market.empty')} style={{ marginTop: 12 }} />
      ) : filtered.length === 0 && !loading ? (
        <Empty description={t(locale, 'common.noResults')} style={{ marginTop: 12 }} />
      ) : (
        <>
          <List loading={loading} dataSource={pageItems} renderItem={renderRow} />
          <ListPager total={total} page={page} onChange={setPage} />
        </>
      )}

      <Drawer
        open={activeDetail !== null}
        onClose={() => setDetail(null)}
        placement="right"
        width={640}
        title={activeDetail ? pickItemDisplay(activeDetail, locale) : ''}
        extra={
          activeDetail ? (
            <Space size={8}>
              {activeDetailBusy ? (
                <Button size="small" disabled>
                  {t(locale, activeDetailBusy)}
                </Button>
              ) : (
                <>
                  {activeDetail.platformSupported ? null : (
                    <Tag>{t(locale, 'market.badge.unsupportedPlatform')}</Tag>
                  )}
                  {activeDetail.installed ? (
                    <>
                      {activeDetail.updateAvailable ? (
                        <Button
                          size="small"
                          type="primary"
                          onClick={() => handleInstall(activeDetail, true)}
                        >
                          {t(locale, 'market.action.update')}
                        </Button>
                      ) : null}
                      <Button danger size="small" onClick={() => void handleUninstall(activeDetail)}>
                        {t(locale, 'market.action.uninstall')}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="small"
                      type="primary"
                      disabled={!activeDetail.platformSupported}
                      onClick={() => handleInstall(activeDetail, false)}
                    >
                      {t(locale, 'workshop.install')}
                    </Button>
                  )}
                </>
              )}
              <Button size="small" onClick={() => setDetail(null)}>
                {t(locale, 'common.close')}
              </Button>
            </Space>
          ) : null
        }
      >
        {activeDetail ? (
          <>
            <div className="ft-market-detail-meta">
              <div className="ft-market-detail-row">
                {activeDetail.official ? (
                  <Tag color="blue">{t(locale, 'market.badge.official')}</Tag>
                ) : (
                  <Tag>{t(locale, 'market.badge.community')}</Tag>
                )}
                <Tag>{`v${activeDetail.version}`}</Tag>
                {formatBytes(activeDetail.artifactSize) ? (
                  <Tag>{formatBytes(activeDetail.artifactSize)}</Tag>
                ) : null}
                {activeDetail.author ? <span>{activeDetail.author}</span> : null}
                {activeDetail.platformSupported ? null : (
                  <Tag>{t(locale, 'market.badge.unsupportedPlatform')}</Tag>
                )}
              </div>
              {repoUrl(activeDetail.url ?? activeDetail.repo) ? (
                <Button
                  type="link"
                  size="small"
                  className="ft-market-repo-link"
                  icon={<GithubOutlined />}
                  onClick={() => void openExternal(repoUrl(activeDetail.url ?? activeDetail.repo))}
                >
                  {t(locale, 'market.action.openRepo')}
                </Button>
              ) : null}
              {activeDetail.kind === 'plugin' && (activeDetail.permissions?.length ?? 0) > 0 ? (
                <div className="ft-market-detail-row">
                  <span className="ft-market-detail-label">
                    {t(locale, 'market.safety.permissions')}
                  </span>
                  {(activeDetail.permissions ?? []).map((perm) => (
                    <Tag key={`perm-${perm}`}>{perm}</Tag>
                  ))}
                </div>
              ) : null}
              {activeDetail.kind === 'plugin' && (activeDetail.capabilities?.length ?? 0) > 0 ? (
                <div className="ft-market-detail-row">
                  <span className="ft-market-detail-label">
                    {t(locale, 'market.safety.capabilities')}
                  </span>
                  {(activeDetail.capabilities ?? []).map((cap) => (
                    <Tag key={`cap-${cap}`}>{cap}</Tag>
                  ))}
                </div>
              ) : null}
            </div>
            {readmeLoading ? (
              <div className="ft-market-loading">
                <Spin />
                <div className="ft-market-loading-text">{t(locale, 'market.readmeLoading')}</div>
              </div>
            ) : readmeFailed || readme === null ? (
              <Empty description={t(locale, 'market.readmeEmpty')} style={{ marginTop: 24 }} />
            ) : (
              <>
                {readme.truncated ? (
                  <div className="ft-market-detail-label">{t(locale, 'toolRow.truncated')}</div>
                ) : null}
                <Markdown>{readme.markdown}</Markdown>
              </>
            )}
          </>
        ) : null}
      </Drawer>

      <Modal
        open={directModalOpen}
        title={t(locale, 'market.direct.title')}
        onCancel={closeDirectModal}
        footer={null}
        width={720}
        destroyOnClose
      >
        <div className="ft-market-direct-desc">{t(locale, 'market.direct.desc')}</div>
        <div className="ft-market-direct-row">
          <Input
            className="ft-market-direct-input"
            value={directInput}
            placeholder={t(locale, 'market.direct.placeholder')}
            allowClear
            disabled={directLoading}
            onChange={(e) => setDirectInput(e.target.value)}
            onPressEnter={() => void inspectRepo()}
          />
          <Button
            type="primary"
            size="small"
            loading={directLoading}
            onClick={() => void inspectRepo()}
          >
            {t(locale, directLoading ? 'market.direct.inspecting' : 'market.direct.inspectBtn')}
          </Button>
        </div>
        {directError ? (
          <Alert type="error" showIcon message={directError} style={{ marginBottom: 10 }} />
        ) : null}
        {directResult ? (
          directResult.items.length === 0 ? (
            <Alert type="info" showIcon message={t(locale, 'market.direct.noPackages')} />
          ) : (
            <>
              <div className="ft-market-detail-label">
                {t(locale, 'market.direct.foundCount', { count: directResult.items.length })}
              </div>
              <div className="ft-market-direct-list">
                {directResult.items.map((candidate) => {
                  const candidateBusy = busyKey(candidate.id)
                  return (
                    <div className="ft-market-direct-item" key={candidate.id}>
                      <div className="ft-market-direct-body">
                        <div className="ft-market-item-head">
                          <span className="ft-market-direct-name">
                            {pickItemDisplay(candidate, locale)}
                          </span>
                          <Tag color="blue">{t(locale, KIND_TAB_KEY[candidate.kind])}</Tag>
                          <Tag>{candidate.slug}</Tag>
                          <Tag>{`v${candidate.version}`}</Tag>
                          {candidate.platformSupported ? null : (
                            <Tag>{t(locale, 'market.badge.unsupportedPlatform')}</Tag>
                          )}
                        </div>
                        <div className="ft-skill-desc">
                          {pickItemDescription(candidate, locale) || candidate.slug}
                        </div>
                      </div>
                      <Button
                        size="small"
                        type="primary"
                        disabled={!candidate.platformSupported || candidateBusy !== null}
                        onClick={() => installDirect(candidate)}
                      >
                        {t(locale, candidateBusy ? 'workshop.installing' : 'workshop.install')}
                      </Button>
                    </div>
                  )
                })}
              </div>
            </>
          )
        ) : null}
      </Modal>

      <Modal
        open={pendingConfirm !== null}
        title={t(locale, 'market.safety.title')}
        onCancel={() => setPendingConfirm(null)}
        onOk={() => void confirmPending()}
        okText={t(locale, 'market.safety.confirmInstall')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{
          type: 'primary',
          loading: confirmBusy,
          ...(scan?.risk === 'warn' ? { danger: true } : {}),
        }}
        width={640}
        zIndex={1050}
        destroyOnClose
      >
        <Alert
          type="warning"
          showIcon
          message={t(locale, 'market.safety.unverifiedNotice')}
          style={{ marginBottom: 10 }}
        />
        {pendingConfirm ? (
          <div className="ft-market-detail-row" style={{ alignItems: 'center', marginBottom: 10 }}>
            <span className="ft-market-detail-label">{pendingConfirm.target.name}</span>
            <Tag>{pendingConfirm.target.slug}</Tag>
            {confirmRepoLink ? (
              <Button
                type="link"
                size="small"
                className="ft-market-repo-link"
                icon={<GithubOutlined />}
                onClick={() => void openExternal(confirmRepoLink)}
              >
                {confirmRepoLink}
              </Button>
            ) : null}
          </div>
        ) : null}
        {pendingConfirm &&
        (pendingConfirm.scan.permissions.length > 0 || pendingConfirm.scan.capabilities.length > 0) ? (
          <div className="ft-market-detail-meta">
            {pendingConfirm.scan.permissions.length > 0 ? (
              <div className="ft-market-detail-row">
                <span className="ft-market-detail-label">
                  {t(locale, 'market.safety.permissions')}
                </span>
                {pendingConfirm.scan.permissions.map((perm) => (
                  <Tag key={`scan-perm-${perm}`}>{perm}</Tag>
                ))}
              </div>
            ) : null}
            {pendingConfirm.scan.capabilities.length > 0 ? (
              <div className="ft-market-detail-row">
                <span className="ft-market-detail-label">
                  {t(locale, 'market.safety.capabilities')}
                </span>
                {pendingConfirm.scan.capabilities.map((cap) => (
                  <Tag key={`scan-cap-${cap}`}>{cap}</Tag>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {pendingConfirm ? (
          pendingConfirm.scan.findings.length === 0 ? (
            <Alert type="info" showIcon message={t(locale, 'market.safety.cleanNotice')} />
          ) : (
            <>
              <div className="ft-market-detail-label">
                {t(locale, 'market.safety.findingsTitle', {
                  count: pendingConfirm.scan.findings.length,
                })}
              </div>
              <div className="ft-market-findings">
                {pendingConfirm.scan.findings.map((finding, index) => (
                  <div className="ft-market-finding" key={`finding-${index}`}>
                    <div className="ft-market-finding-head">
                      <Tag>{finding.level}</Tag>
                      <code className="ft-market-finding-kind">{finding.kind}</code>
                      <span>
                        {finding.line === undefined
                          ? finding.file
                          : `${finding.file}:${finding.line}`}
                      </span>
                    </div>
                    <code className="ft-market-finding-code">{finding.text}</code>
                  </div>
                ))}
              </div>
            </>
          )
        ) : null}
      </Modal>
    </div>
  )
}
