import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
} from 'react'
import { Button, Input, Modal } from 'antd'
import {
  ArrowUpOutlined,
  CheckOutlined,
  CloseOutlined,
  CopyOutlined,
  DownloadOutlined,
  FolderOutlined,
  LinkOutlined,
  PlusOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import {
  createServerDirectory,
  getWebConnectionState,
  isWebRuntime,
  listServerDirectory,
  onWebConnectionChange,
  onWebDialogRequest,
  onWebErrorBox,
  onWebLinkNotice,
  relayOAuthCallback,
  respondToWebDialog,
  uploadBrowserFiles,
  type WebConnectionState,
  type WebDialogRequest,
  type WebErrorBoxPayload,
  type WebExternalLinkNotice,
  type WebFsEntry,
  type WebUploadFileInput,
} from './webIpcClient'

function prefersZh(): boolean {
  if (typeof navigator === 'undefined') return false
  return (navigator.language || 'en').toLowerCase().startsWith('zh')
}

/** True when an external URL is an OAuth authorize request with a loopback callback. */
function hasLoopbackRedirectUri(url: string): boolean {
  return (
    /redirect_uri=https?%3A%2F%2F(?:127\.0\.0\.1|localhost)/i.test(url) ||
    /redirect_uri=https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(url)
  )
}

export default function WebUiHostOverlay(): JSX.Element | null {
  if (!isWebRuntime()) return null
  return <WebUiHostOverlayInner />
}

function WebUiHostOverlayInner(): JSX.Element {
  const zh = prefersZh()
  const [connection, setConnection] = useState<WebConnectionState>(() =>
    getWebConnectionState(),
  )
  const [notices, setNotices] = useState<WebExternalLinkNotice[]>([])
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [dialogs, setDialogs] = useState<WebDialogRequest[]>([])
  const [errorBox, setErrorBox] = useState<WebErrorBoxPayload | null>(null)
  const [relayOpen, setRelayOpen] = useState(false)
  const [relayUrl, setRelayUrl] = useState('')
  const [relayBusy, setRelayBusy] = useState(false)
  const [relayResult, setRelayResult] = useState<{
    ok: boolean
    message: string
  } | null>(null)

  useEffect(() => {
    const offConnection = onWebConnectionChange(setConnection)
    const offLink = onWebLinkNotice((notice) => {
      setNotices((prev) => {
        let next = prev.filter((item) => item.url !== notice.url)
        if (notice.kind === 'external' && hasLoopbackRedirectUri(notice.url)) {
          next = next.filter(
            (item) =>
              !(item.kind === 'external' && hasLoopbackRedirectUri(item.url)),
          )
        }
        return [...next, notice].slice(-3)
      })
    })
    const offDialog = onWebDialogRequest((request) => {
      setDialogs((prev) => [...prev, request])
    })
    const offError = onWebErrorBox((payload) => {
      setErrorBox(payload)
    })
    return () => {
      offConnection()
      offLink()
      offDialog()
      offError()
    }
  }, [])

  // Remote devices receive an OAuth redirect aimed at 127.0.0.1/localhost. The
  // login flow can dispatch this custom event with the pasted callback URL.
  useEffect(() => {
    const handleRelayEvent = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      let initial = ''
      if (typeof detail === 'string') {
        initial = detail
      } else if (detail && typeof detail === 'object') {
        const rec = detail as Record<string, unknown>
        if (typeof rec.callbackUrl === 'string') initial = rec.callbackUrl
        else if (typeof rec.url === 'string') initial = rec.url
      }
      setRelayUrl(initial)
      setRelayResult(null)
      setRelayOpen(true)
    }
    window.addEventListener('fatiao:web-oauth-relay', handleRelayEvent)
    return () => {
      window.removeEventListener('fatiao:web-oauth-relay', handleRelayEvent)
    }
  }, [])

  const finishDialog = useCallback((reqId: string, result: unknown): void => {
    setDialogs((prev) => prev.filter((item) => item.reqId !== reqId))
    void respondToWebDialog(reqId, result)
  }, [])

  const copyLink = async (notice: WebExternalLinkNotice): Promise<void> => {
    try {
      const absolute = notice.url.startsWith('http')
        ? notice.url
        : `${window.location.origin}${notice.url}`
      await navigator.clipboard.writeText(absolute)
      setCopiedId(notice.id)
      window.setTimeout(() => {
        setCopiedId((current) => (current === notice.id ? null : current))
      }, 1500)
    } catch {
      /* clipboard may be unavailable over insecure origins */
    }
  }

  const handleRelaySubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const url = relayUrl.trim()
    if (!url || relayBusy) return
    setRelayBusy(true)
    setRelayResult(null)
    void relayOAuthCallback(url).then((res) => {
      setRelayBusy(false)
      if (res.ok) {
        setNotices((prev) =>
          prev.filter(
            (item) =>
              !(item.kind === 'external' && hasLoopbackRedirectUri(item.url)),
          ),
        )
        setRelayResult({
          ok: true,
          message: zh
            ? `回调已中继（状态 ${res.status ?? 200}）。`
            : `Callback relayed (status ${res.status ?? 200}).`,
        })
      } else {
        setRelayResult({
          ok: false,
          message:
            res.error ||
            (zh ? '中继失败，请检查回调地址。' : 'Relay failed. Check the URL.'),
        })
      }
    })
  }

  const activeDialog = dialogs.length > 0 ? dialogs[0] : null

  return (
    <div className="ft-web-host-overlay">
      {connection === 'reconnecting' ? (
        <div className="ft-web-reconnect-bar" role="status">
          {zh ? '连接已断开，正在重连…' : 'Connection lost. Reconnecting...'}
        </div>
      ) : null}

      {notices.length > 0 ? (
        <div className="ft-web-link-notices">
          {notices.map((notice) => (
            <div key={notice.id} className="ft-web-link-bar" role="status">
              <span className="ft-web-link-bar-icon" aria-hidden="true">
                {notice.kind === 'download' ? (
                  <DownloadOutlined />
                ) : (
                  <LinkOutlined />
                )}
              </span>
              <a
                className="ft-web-link-bar-url"
                href={notice.url}
                target="_blank"
                rel="noopener noreferrer"
                {...(notice.kind === 'download' && notice.filename
                  ? { download: notice.filename }
                  : {})}
              >
                {notice.filename || notice.url}
              </a>
              <button
                type="button"
                className="ft-web-link-bar-btn"
                aria-label={zh ? '复制链接' : 'Copy link'}
                onClick={() => void copyLink(notice)}
              >
                {copiedId === notice.id ? <CheckOutlined /> : <CopyOutlined />}
              </button>
              {notice.kind === 'external' && hasLoopbackRedirectUri(notice.url) ? (
                <button
                  type="button"
                  className="ft-web-link-bar-btn"
                  style={{ flex: '0 0 auto', width: 'auto', padding: '0 8px', fontSize: 12, whiteSpace: 'nowrap' }}
                  aria-label={zh ? '粘贴回调链接' : 'Paste callback URL'}
                  onClick={() => {
                    setRelayUrl('')
                    setRelayResult(null)
                    setRelayOpen(true)
                  }}
                >
                  {zh ? '粘贴回调链接' : 'Paste callback URL'}
                </button>
              ) : null}
              <button
                type="button"
                className="ft-web-link-bar-btn"
                aria-label={zh ? '关闭通知' : 'Dismiss'}
                onClick={() => {
                  setNotices((prev) =>
                    prev.filter((item) => item.id !== notice.id),
                  )
                }}
              >
                <CloseOutlined />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {activeDialog?.kind === 'openDirectory' ? (
        <DirectoryPickerModal
          key={activeDialog.reqId}
          request={activeDialog}
          zh={zh}
          onDone={finishDialog}
        />
      ) : null}

      {activeDialog?.kind === 'openFile' ? (
        <FileUploadModal
          key={activeDialog.reqId}
          request={activeDialog}
          zh={zh}
          onDone={finishDialog}
        />
      ) : null}

      {activeDialog?.kind === 'messageBox' ? (
        <MessageBoxModal
          key={activeDialog.reqId}
          request={activeDialog}
          onDone={finishDialog}
        />
      ) : null}

      <Modal
        open={errorBox !== null}
        title={errorBox?.title || (zh ? '错误' : 'Error')}
        onCancel={() => setErrorBox(null)}
        footer={
          <Button type="primary" onClick={() => setErrorBox(null)}>
            {zh ? '确定' : 'OK'}
          </Button>
        }
      >
        <div className="ft-web-message-detail">{errorBox?.content}</div>
      </Modal>

      <Modal
        open={relayOpen}
        title={zh ? '中继 OAuth 回调' : 'Relay OAuth callback'}
        onCancel={() => setRelayOpen(false)}
        footer={null}
      >
        <form className="ft-web-oauth-relay" onSubmit={handleRelaySubmit}>
          <p className="ft-web-oauth-relay-hint">
            {zh
              ? '将远程浏览器地址栏中的 127.0.0.1 回调地址粘贴到此处。'
              : 'Paste the 127.0.0.1 callback URL from the remote browser here.'}
          </p>
          <Input
            value={relayUrl}
            onChange={(e) => {
              setRelayUrl(e.target.value)
              setRelayResult(null)
            }}
            placeholder="http://127.0.0.1:.../callback?code=..."
            className="ft-web-oauth-relay-input"
          />
          {relayResult ? (
            <div
              className={
                relayResult.ok
                  ? 'ft-web-oauth-relay-ok'
                  : 'ft-web-oauth-relay-error'
              }
              role="status"
            >
              {relayResult.message}
            </div>
          ) : null}
          <div className="ft-web-dir-picker-actions">
            <Button onClick={() => setRelayOpen(false)}>
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button type="primary" htmlType="submit" loading={relayBusy}>
              {zh ? '提交' : 'Submit'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  )
}

interface DialogModalProps {
  request: WebDialogRequest
  zh: boolean
  onDone: (reqId: string, result: unknown) => void
}

function DirectoryPickerModal({
  request,
  zh,
  onDone,
}: DialogModalProps): JSX.Element {
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<WebFsEntry[]>([])
  const [pathInput, setPathInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [newFolderName, setNewFolderName] = useState('')
  const [creating, setCreating] = useState(false)

  const load = useCallback(
    (target?: string): void => {
      setLoading(true)
      setError(null)
      void listServerDirectory(target).then((res) => {
        setLoading(false)
        if (!res.ok) {
          setError(
            res.error || (zh ? '无法读取目录。' : 'Failed to read directory.'),
          )
          return
        }
        setCurrentPath(res.currentPath)
        setPathInput(res.currentPath)
        setParentPath(res.parentPath)
        const sorted = res.entries.slice().sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        setEntries(sorted)
      })
    },
    [zh],
  )

  useEffect(() => {
    const options = request.options ?? {}
    const initial =
      typeof options.defaultPath === 'string'
        ? options.defaultPath
        : typeof options.path === 'string'
          ? options.path
          : undefined
    load(initial)
  }, [load, request])

  const handleGo = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const target = pathInput.trim()
    if (target) load(target)
  }

  const handleCreateFolder = (): void => {
    const name = newFolderName.trim()
    if (!name || creating || !currentPath) return
    setCreating(true)
    setError(null)
    void createServerDirectory(currentPath, name).then((res) => {
      setCreating(false)
      if (!res.ok) {
        setError(
          res.error || (zh ? '创建文件夹失败。' : 'Failed to create folder.'),
        )
        return
      }
      setNewFolderName('')
      load(res.path || currentPath)
    })
  }

  const cancel = (): void => {
    onDone(request.reqId, { canceled: true, filePaths: [] })
  }

  const confirm = (): void => {
    onDone(request.reqId, { canceled: false, filePaths: [currentPath] })
  }

  return (
    <Modal
      open
      title={zh ? '选择目录' : 'Choose folder'}
      width={560}
      onCancel={cancel}
      footer={[
        <Button key="cancel" onClick={cancel}>
          {zh ? '取消' : 'Cancel'}
        </Button>,
        <Button key="ok" type="primary" disabled={!currentPath} onClick={confirm}>
          {zh ? '选择此目录' : 'Select folder'}
        </Button>,
      ]}
    >
      <div className="ft-web-dir-picker">
        <form className="ft-web-dir-picker-toolbar" onSubmit={handleGo}>
          <Button
            icon={<ArrowUpOutlined />}
            disabled={!parentPath || loading}
            onClick={() => {
              if (parentPath) load(parentPath)
            }}
          >
            {zh ? '上级' : 'Up'}
          </Button>
          <Input
            className="ft-web-dir-picker-path"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            aria-label={zh ? '目录路径' : 'Directory path'}
          />
          <Button htmlType="submit" loading={loading}>
            {zh ? '前往' : 'Go'}
          </Button>
        </form>
        <div className="ft-web-dir-picker-new">
          <Input
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder={zh ? '新建文件夹名称' : 'New folder name'}
          />
          <Button
            icon={<PlusOutlined />}
            loading={creating}
            disabled={!newFolderName.trim() || !currentPath}
            onClick={handleCreateFolder}
          >
            {zh ? '新建' : 'New folder'}
          </Button>
        </div>
        {error ? (
          <div className="ft-web-dir-picker-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="ft-web-dir-picker-list" role="list">
          {loading ? (
            <div className="ft-web-dir-picker-empty">
              {zh ? '加载中…' : 'Loading...'}
            </div>
          ) : null}
          {!loading && entries.length === 0 ? (
            <div className="ft-web-dir-picker-empty">
              {zh ? '空目录' : 'Empty folder'}
            </div>
          ) : null}
          {!loading
            ? entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  role="listitem"
                  className="ft-web-dir-picker-entry"
                  disabled={!entry.isDirectory}
                  onClick={() => {
                    if (entry.isDirectory) load(entry.path)
                  }}
                >
                  <FolderOutlined />
                  <span>{entry.name}</span>
                </button>
              ))
            : null}
        </div>
        <div className="ft-web-dir-picker-current" title={currentPath}>
          {currentPath}
        </div>
      </div>
    </Modal>
  )
}

function FileUploadModal({
  request,
  zh,
  onDone,
}: DialogModalProps): JSX.Element {
  const options = request.options ?? {}
  const properties = Array.isArray(options.properties)
    ? options.properties.filter(
        (item): item is string => typeof item === 'string',
      )
    : []
  const multiple = properties.includes('multiSelections')
  const [selected, setSelected] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<string | null>(null)

  const cancel = (): void => {
    if (busy) return
    onDone(request.reqId, { canceled: true, filePaths: [] })
  }

  const handleUpload = (): void => {
    if (busy) return
    if (selected.length === 0) {
      setError(zh ? '请先选择文件。' : 'Choose at least one file.')
      return
    }
    setBusy(true)
    setError(null)
    setStatus(zh ? '正在读取文件…' : 'Reading files...')
    void (async () => {
      try {
        const payloads: WebUploadFileInput[] = []
        for (let i = 0; i < selected.length; i++) {
          const file = selected[i]
          setStatus(
            zh
              ? `正在读取 ${i + 1}/${selected.length}…`
              : `Reading ${i + 1}/${selected.length}...`,
          )
          const buffer = await file.arrayBuffer()
          payloads.push({ name: file.name, bytes: new Uint8Array(buffer) })
        }
        setStatus(zh ? '正在上传…' : 'Uploading...')
        const res = await uploadBrowserFiles(payloads)
        if (!res.ok) {
          setBusy(false)
          setStatus('')
          setError(
            res.error || (zh ? '上传失败。' : 'Upload failed.'),
          )
          return
        }
        setBusy(false)
        setStatus('')
        onDone(request.reqId, { canceled: false, filePaths: res.paths })
      } catch (e) {
        setBusy(false)
        setStatus('')
        setError(
          e instanceof Error
            ? e.message
            : zh
              ? '上传失败。'
              : 'Upload failed.',
        )
      }
    })()
  }

  return (
    <Modal
      open
      title={zh ? '上传文件' : 'Upload files'}
      width={520}
      onCancel={cancel}
      footer={[
        <Button key="cancel" onClick={cancel} disabled={busy}>
          {zh ? '取消' : 'Cancel'}
        </Button>,
        <Button
          key="upload"
          type="primary"
          icon={<UploadOutlined />}
          loading={busy}
          disabled={selected.length === 0}
          onClick={handleUpload}
        >
          {zh ? '上传' : 'Upload'}
        </Button>,
      ]}
    >
      <div className="ft-web-upload">
        <input
          className="ft-web-upload-input"
          type="file"
          multiple={multiple}
          onChange={(e) => {
            const list = e.target.files ? Array.from(e.target.files) : []
            setSelected(multiple ? list : list.slice(0, 1))
            setError(null)
          }}
        />
        <div className="ft-web-upload-hint">
          {selected.length > 0
            ? zh
              ? `已选择 ${selected.length} 个文件：${selected
                  .map((f) => f.name)
                  .join('、')}`
              : `${selected.length} file(s) selected: ${selected
                  .map((f) => f.name)
                  .join(', ')}`
            : multiple
              ? zh
                ? '可一次选择多个文件。'
                : 'You can select multiple files.'
              : zh
                ? '请选择一个文件。'
                : 'Choose one file.'}
        </div>
        {error ? (
          <div className="ft-web-upload-error" role="alert">
            {error}
          </div>
        ) : null}
        {status ? (
          <div className="ft-web-upload-status" role="status">
            {status}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

function MessageBoxModal({
  request,
  onDone,
}: Omit<DialogModalProps, 'zh'>): JSX.Element {
  const options = request.options ?? {}
  const buttons = Array.isArray(options.buttons)
    ? options.buttons.filter(
        (item): item is string => typeof item === 'string',
      )
    : []
  const labels = buttons.length > 0 ? buttons : ['OK']
  const title =
    typeof options.title === 'string' && options.title
      ? options.title
      : 'Fatiao'
  const message = typeof options.message === 'string' ? options.message : ''
  const detail = typeof options.detail === 'string' ? options.detail : ''
  const cancelId =
    typeof options.cancelId === 'number' ? options.cancelId : labels.length - 1
  const defaultId =
    typeof options.defaultId === 'number' ? options.defaultId : 0

  const respond = (index: number): void => {
    onDone(request.reqId, { response: index, checkboxChecked: false })
  }

  return (
    <Modal
      open
      title={title}
      onCancel={() => respond(cancelId)}
      footer={labels.map((label, index) => (
        <Button
          key={`${index}-${label}`}
          type={index === defaultId ? 'primary' : 'default'}
          onClick={() => respond(index)}
        >
          {label}
        </Button>
      ))}
    >
      <div className="ft-web-message-box">
        {message ? <div className="ft-web-message-text">{message}</div> : null}
        {detail ? (
          <div className="ft-web-message-detail">{detail}</div>
        ) : null}
      </div>
    </Modal>
  )
}
