// Browser transport that satisfies the Electron preload contract (`window.api`).
//
// In WebUI mode the renderer is served over HTTP from the desktop host. There is
// no real `electron` module, so `preload/index.ts` is transformed to import the
// shims below. Every renderer IPC channel is forwarded to `POST /api/rpc` (or
// `WS /api/events` for pushes); native-only window/tray channels are local
// no-ops. The module is intentionally DOM-safe at import time so it can be
// loaded by Node selfchecks without a browser.

import { decodeWebRpcValue, encodeWebRpcValue, uint8ToBase64 } from './webRpcCodec'

export type WebConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'unauthorized'

export type WebDialogKind = 'openDirectory' | 'openFile' | 'messageBox'

export interface WebDialogRequest {
  reqId: string
  kind: WebDialogKind
  options?: Record<string, unknown>
}

export interface WebExternalLinkNotice {
  id: string
  url: string
  kind: 'external' | 'download'
  filename?: string
}

export interface WebErrorBoxPayload {
  title: string
  content: string
}

export interface WebDownloadItem {
  token: string
  filename: string
}

export interface WebLoginResult {
  ok: boolean
  status: number
  error?: string
}

export interface WebFsEntry {
  name: string
  path: string
  isDirectory: boolean
}

export interface WebFsListResult {
  ok: boolean
  currentPath: string
  parentPath: string | null
  entries: WebFsEntry[]
  error?: string
}

export interface WebUploadFileInput {
  name: string
  b64?: string
  bytes?: Uint8Array | ArrayBuffer
}

interface WebRpcPayload {
  ok?: boolean
  result?: unknown
  error?: unknown
  downloads?: unknown
}

interface WebRuntimeGlobal {
  __fatiaoWebRuntime?: boolean
}

function runtimeGlobal(): WebRuntimeGlobal {
  return globalThis as unknown as WebRuntimeGlobal
}

export function isWebRuntime(): boolean {
  if (runtimeGlobal().__fatiaoWebRuntime === true) return true
  if (typeof document === 'undefined') return false
  const doc = document as Document | undefined
  return doc?.documentElement?.dataset?.runtime === 'web'
}

export function markWebRuntime(): void {
  runtimeGlobal().__fatiaoWebRuntime = true
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    root.dataset.runtime = 'web'
    root.dataset.platform = 'linux'
    if (!root.dataset.theme) {
      root.dataset.theme = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
        ? 'dark'
        : 'light'
    }
  }
}

// ── Connection state + UI host subscriptions ───────────────────────────────

let connectionState: WebConnectionState = 'idle'
const connectionListeners = new Set<(state: WebConnectionState) => void>()
const dialogListeners = new Set<(request: WebDialogRequest) => void>()
const linkListeners = new Set<(notice: WebExternalLinkNotice) => void>()
const errorBoxListeners = new Set<(payload: WebErrorBoxPayload) => void>()

export function getWebConnectionState(): WebConnectionState {
  return connectionState
}

function setConnectionState(next: WebConnectionState): void {
  if (connectionState === next) return
  connectionState = next
  for (const listener of [...connectionListeners]) {
    try {
      listener(next)
    } catch {
      /* a broken subscriber must not stall the transport */
    }
  }
}

export function onWebConnectionChange(
  listener: (state: WebConnectionState) => void,
): () => void {
  connectionListeners.add(listener)
  return () => {
    connectionListeners.delete(listener)
  }
}

export function onWebDialogRequest(
  listener: (request: WebDialogRequest) => void,
): () => void {
  dialogListeners.add(listener)
  return () => {
    dialogListeners.delete(listener)
  }
}

export function onWebLinkNotice(
  listener: (notice: WebExternalLinkNotice) => void,
): () => void {
  linkListeners.add(listener)
  return () => {
    linkListeners.delete(listener)
  }
}

export function onWebErrorBox(
  listener: (payload: WebErrorBoxPayload) => void,
): () => void {
  errorBoxListeners.add(listener)
  return () => {
    errorBoxListeners.delete(listener)
  }
}

let noticeSeq = 0
function emitLinkNotice(
  url: string,
  kind: 'external' | 'download',
  filename?: string,
): void {
  const notice: WebExternalLinkNotice = {
    id: `web-link-${++noticeSeq}`,
    url,
    kind,
    ...(filename ? { filename } : {}),
  }
  for (const listener of [...linkListeners]) {
    try {
      listener(notice)
    } catch {
      /* ignore subscriber failure */
    }
  }
}

// ── IPC listener registry ──────────────────────────────────────────────────

type IpcListener = (event: unknown, ...args: unknown[]) => void
const ipcListeners = new Map<string, Set<IpcListener>>()

function dispatchIpcEvent(channel: string, args: unknown[]): void {
  const listeners = ipcListeners.get(channel)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    try {
      listener({}, ...args)
    } catch {
      /* ignore listener failure */
    }
  }
}

// ── HTTP auth helpers ──────────────────────────────────────────────────────

export async function checkWebAuthStatus(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/status', {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (!res.ok) return false
    const data = (await res.json()) as { authenticated?: unknown }
    return data?.authenticated === true
  } catch {
    return false
  }
}

export async function webLogin(token: string): Promise<WebLoginResult> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    let error: string | undefined
    try {
      const data = (await res.json()) as { error?: unknown }
      if (typeof data?.error === 'string') error = data.error
    } catch {
      /* empty error body */
    }
    if (res.ok) return { ok: true, status: res.status }
    return { ok: false, status: res.status, ...(error ? { error } : {}) }
  } catch (e) {
    return {
      ok: false,
      status: 0,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export async function webLogout(): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (res.ok) markUnauthorized()
    return { ok: res.ok, status: res.status }
  } catch {
    return { ok: false, status: 0 }
  }
}

// ── Dialog / fs / upload / OAuth relay helpers ─────────────────────────────

export async function respondToWebDialog(
  reqId: string,
  result: unknown,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/dialog/respond', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reqId, result }),
    })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: unknown
      error?: unknown
    }
    return {
      ok: data?.ok !== false,
      ...(typeof data?.error === 'string' ? { error: data.error } : {}),
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function uploadBrowserFiles(
  files: WebUploadFileInput[],
): Promise<{ ok: boolean; paths: string[]; error?: string }> {
  try {
    const encoded = files.map((file) => {
      let b64 = typeof file.b64 === 'string' ? file.b64 : ''
      if (!b64 && file.bytes) {
        const u8 =
          file.bytes instanceof Uint8Array
            ? file.bytes
            : new Uint8Array(file.bytes)
        b64 = uint8ToBase64(u8)
      }
      return { name: file.name, b64 }
    })
    const res = await fetch('/api/upload', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: encoded }),
    })
    if (res.status === 401) {
      markUnauthorized()
      return { ok: false, paths: [], error: 'unauthorized' }
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: unknown
      paths?: unknown
      error?: unknown
    }
    if (!res.ok || data?.ok === false) {
      return {
        ok: false,
        paths: [],
        error:
          typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`,
      }
    }
    const paths = Array.isArray(data?.paths)
      ? data.paths.filter((p): p is string => typeof p === 'string')
      : []
    return { ok: true, paths }
  } catch (e) {
    return {
      ok: false,
      paths: [],
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

function parseFsEntries(raw: unknown): WebFsEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: WebFsEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (
      typeof rec.name === 'string' &&
      typeof rec.path === 'string' &&
      typeof rec.isDirectory === 'boolean'
    ) {
      entries.push({
        name: rec.name,
        path: rec.path,
        isDirectory: rec.isDirectory,
      })
    }
  }
  return entries
}

export async function listServerDirectory(
  path?: string,
): Promise<WebFsListResult> {
  const query =
    typeof path === 'string' && path.length > 0
      ? `?path=${encodeURIComponent(path)}`
      : ''
  try {
    const res = await fetch(`/api/fs/list${query}`, {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (res.status === 401) {
      markUnauthorized()
      return {
        ok: false,
        currentPath: '',
        parentPath: null,
        entries: [],
        error: 'unauthorized',
      }
    }
    const data = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >
    const currentPath =
      typeof data.currentPath === 'string' ? data.currentPath : ''
    const parentPath =
      typeof data.parentPath === 'string' ? data.parentPath : null
    const error = typeof data.error === 'string' ? data.error : undefined
    if (!res.ok || data.ok === false) {
      return {
        ok: false,
        currentPath,
        parentPath,
        entries: [],
        ...(error ? { error } : { error: `HTTP ${res.status}` }),
      }
    }
    return {
      ok: true,
      currentPath,
      parentPath,
      entries: parseFsEntries(data.entries),
    }
  } catch (e) {
    return {
      ok: false,
      currentPath: '',
      parentPath: null,
      entries: [],
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export async function createServerDirectory(
  parentPath: string,
  name: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const res = await fetch('/api/fs/mkdir', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentPath, name }),
    })
    if (res.status === 401) {
      markUnauthorized()
      return { ok: false, error: 'unauthorized' }
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: unknown
      path?: unknown
      error?: unknown
    }
    if (!res.ok || data?.ok === false) {
      return {
        ok: false,
        ...(typeof data?.error === 'string'
          ? { error: data.error }
          : { error: `HTTP ${res.status}` }),
      }
    }
    return {
      ok: true,
      ...(typeof data?.path === 'string' ? { path: data.path } : {}),
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function relayOAuthCallback(
  callbackUrl: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch('/api/oauth/relay-callback', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callbackUrl }),
    })
    const data = (await res.json().catch(() => ({}))) as {
      ok?: unknown
      status?: unknown
      error?: unknown
    }
    if (!res.ok || data?.ok === false) {
      return {
        ok: false,
        ...(typeof data?.status === 'number' ? { status: data.status } : {}),
        ...(typeof data?.error === 'string'
          ? { error: data.error }
          : { error: `HTTP ${res.status}` }),
      }
    }
    return {
      ok: true,
      ...(typeof data?.status === 'number' ? { status: data.status } : {}),
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export function webDownloadUrl(token: string): string {
  return `/api/download/${encodeURIComponent(token)}`
}

const DOWNLOAD_NOTICE_DEDUPE_MS = 5000
const DOWNLOAD_NOTICE_DEDUPE_MAX = 64
const recentDownloadNotices = new Map<string, number>()

function claimDownloadNotification(token: string): boolean {
  const now = Date.now()
  for (const [key, ts] of recentDownloadNotices) {
    if (now - ts > DOWNLOAD_NOTICE_DEDUPE_MS) recentDownloadNotices.delete(key)
  }
  const last = recentDownloadNotices.get(token)
  if (last !== undefined && now - last <= DOWNLOAD_NOTICE_DEDUPE_MS) return false
  recentDownloadNotices.set(token, now)
  while (recentDownloadNotices.size > DOWNLOAD_NOTICE_DEDUPE_MAX) {
    const oldest = recentDownloadNotices.keys().next().value
    if (oldest === undefined) break
    recentDownloadNotices.delete(oldest)
  }
  return true
}

function resolveDownloadFilename(rec: Record<string, unknown>): string {
  return typeof rec.filename === 'string' && rec.filename
    ? rec.filename
    : typeof rec.fileName === 'string'
      ? rec.fileName
      : ''
}

function mountDownloadAnchor(token: string, filename: string): void {
  if (typeof document === 'undefined') return
  try {
    const anchor = document.createElement('a')
    anchor.href = webDownloadUrl(token)
    if (filename) anchor.download = filename
    anchor.rel = 'noopener noreferrer'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
  } catch {
    /* the link notice bar remains available as a manual fallback */
  }
}

export function triggerBrowserDownload(token: string, filename: string): void {
  if (!claimDownloadNotification(token)) return
  mountDownloadAnchor(token, filename)
}

function notifyDownload(token: string, filename: string): void {
  if (!claimDownloadNotification(token)) return
  emitLinkNotice(webDownloadUrl(token), 'download', filename)
  mountDownloadAnchor(token, filename)
}

// ── WebSocket event stream ─────────────────────────────────────────────────

let socket: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectDelayMs = 500
let eventsWanted = false
let manualClose = false

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function markUnauthorized(): void {
  setConnectionState('unauthorized')
  eventsWanted = false
  clearReconnectTimer()
  const current = socket
  socket = null
  if (current) {
    try {
      current.close()
    } catch {
      /* ignore */
    }
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return
  setConnectionState('reconnecting')
  const delay = reconnectDelayMs
  reconnectDelayMs = Math.min(10_000, reconnectDelayMs * 2)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (!eventsWanted || manualClose || connectionState === 'unauthorized') return
    connectWebEvents()
  }, delay)
}

function routeEventChannel(channel: string, args: unknown[]): void {
  const first = args[0]
  if (channel === 'web:openExternal') {
    const rec =
      first && typeof first === 'object'
        ? (first as Record<string, unknown>)
        : null
    if (rec && typeof rec.url === 'string' && rec.url.length > 0) {
      emitLinkNotice(rec.url, 'external')
    }
    return
  }
  if (channel === 'web:downloadFile') {
    const rec =
      first && typeof first === 'object'
        ? (first as Record<string, unknown>)
        : null
    if (rec && typeof rec.token === 'string') {
      const filename = resolveDownloadFilename(rec)
      notifyDownload(rec.token, filename)
    }
    return
  }
  if (channel === 'web:dialog:request') {
    const rec =
      first && typeof first === 'object'
        ? (first as Record<string, unknown>)
        : null
    if (!rec || typeof rec.reqId !== 'string') return
    const kind = rec.kind
    if (kind !== 'openDirectory' && kind !== 'openFile' && kind !== 'messageBox') {
      return
    }
    const options =
      rec.options && typeof rec.options === 'object'
        ? (rec.options as Record<string, unknown>)
        : undefined
    const request: WebDialogRequest = {
      reqId: rec.reqId,
      kind,
      ...(options ? { options } : {}),
    }
    for (const listener of [...dialogListeners]) {
      try {
        listener(request)
      } catch {
        /* ignore */
      }
    }
    return
  }
  if (channel === 'web:errorBox') {
    const rec =
      first && typeof first === 'object'
        ? (first as Record<string, unknown>)
        : null
    const payload: WebErrorBoxPayload = {
      title: rec && typeof rec.title === 'string' ? rec.title : 'Fatiao',
      content:
        rec && typeof rec.content === 'string' ? rec.content : '',
    }
    for (const listener of [...errorBoxListeners]) {
      try {
        listener(payload)
      } catch {
        /* ignore */
      }
    }
    return
  }
  dispatchIpcEvent(channel, args)
}

function handleEventMessage(raw: unknown): void {
  if (typeof raw !== 'string') return
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const msg = parsed as Record<string, unknown>
  if (msg.type !== 'event' || typeof msg.channel !== 'string') return
  const rawArgs = Array.isArray(msg.args) ? msg.args : []
  const args = rawArgs.map((arg) => decodeWebRpcValue(arg))
  routeEventChannel(msg.channel, args)
}

export function connectWebEvents(): void {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return
  eventsWanted = true
  manualClose = false
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return
  }
  if (connectionState === 'idle' || connectionState === 'unauthorized') {
    setConnectionState('connecting')
  }
  const protocol =
    window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = `${protocol}//${window.location.host}/api/events`
  let next: WebSocket
  try {
    next = new WebSocket(url)
  } catch {
    scheduleReconnect()
    return
  }
  socket = next
  next.onopen = () => {
    if (socket !== next) return
    reconnectDelayMs = 500
    setConnectionState('connected')
  }
  next.onmessage = (event: MessageEvent) => {
    if (socket !== next) return
    handleEventMessage(event.data)
  }
  next.onerror = () => {
    /* onclose follows and drives reconnect */
  }
  next.onclose = () => {
    if (socket === next) socket = null
    if (manualClose || !eventsWanted || connectionState === 'unauthorized') {
      return
    }
    scheduleReconnect()
  }
}

export function disconnectWebEvents(): void {
  eventsWanted = false
  manualClose = true
  clearReconnectTimer()
  reconnectDelayMs = 500
  const current = socket
  socket = null
  if (current) {
    try {
      current.close()
    } catch {
      /* ignore */
    }
  }
  if (connectionState !== 'unauthorized') setConnectionState('idle')
}

// ── HTTP RPC bridge ────────────────────────────────────────────────────────

function unauthorizedError(): Error {
  const err = new Error('WebUI unauthorized') as Error & { code?: string }
  err.code = 'E_WEB_UNAUTHORIZED'
  return err
}

export function createRpcId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.()
    if (typeof uuid === 'string' && uuid.length > 0) return uuid
  } catch {
    /* fall back below when crypto.randomUUID is unavailable */
  }
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function finalizeWebRpcPayload(payload: WebRpcPayload): unknown {
  if (!payload || typeof payload !== 'object' || payload.ok !== true) {
    const message =
      payload && typeof payload.error === 'string'
        ? payload.error
        : 'Web RPC failed'
    throw new Error(message)
  }
  if (Array.isArray(payload.downloads)) {
    for (const item of payload.downloads) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (typeof rec.token === 'string') {
        const filename = resolveDownloadFilename(rec)
        notifyDownload(rec.token, filename)
      }
    }
  }
  return decodeWebRpcValue(payload.result)
}

interface WebRpcPollConfig {
  initialDelayMs: number
  maxDelayMs: number
  maxWaitMs: number
}

const DEFAULT_WEB_RPC_POLL_CONFIG: WebRpcPollConfig = {
  initialDelayMs: 500,
  maxDelayMs: 2000,
  maxWaitMs: 15 * 60_000,
}

let webRpcPollConfig: WebRpcPollConfig = { ...DEFAULT_WEB_RPC_POLL_CONFIG }

export function setWebRpcPollConfigForTest(
  opts?: {
    initialDelayMs?: number
    maxDelayMs?: number
    maxWaitMs?: number
  } | null,
): void {
  if (!opts) {
    webRpcPollConfig = { ...DEFAULT_WEB_RPC_POLL_CONFIG }
    return
  }
  webRpcPollConfig = {
    initialDelayMs:
      typeof opts.initialDelayMs === 'number' && opts.initialDelayMs >= 0
        ? opts.initialDelayMs
        : DEFAULT_WEB_RPC_POLL_CONFIG.initialDelayMs,
    maxDelayMs:
      typeof opts.maxDelayMs === 'number' && opts.maxDelayMs >= 0
        ? opts.maxDelayMs
        : DEFAULT_WEB_RPC_POLL_CONFIG.maxDelayMs,
    maxWaitMs:
      typeof opts.maxWaitMs === 'number' && opts.maxWaitMs >= 0
        ? opts.maxWaitMs
        : DEFAULT_WEB_RPC_POLL_CONFIG.maxWaitMs,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function nextPollDelay(delayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, Math.max(delayMs + 1, Math.round(delayMs * 1.5)))
}

function isTransientProxyStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504
}

const MAX_CONSECUTIVE_POLL_TRANSIENT_ERRORS = 5

async function recoverWebRpcResult(
  rpcId: string,
  originalError: unknown,
): Promise<unknown> {
  const config = webRpcPollConfig
  const maxDelayMs = Math.max(0, config.maxDelayMs)
  const deadline = Date.now() + Math.max(0, config.maxWaitMs)
  let delayMs = Math.max(0, config.initialDelayMs)
  let transientFailures = 0

  const countTransientFailure = (): void => {
    transientFailures += 1
    if (transientFailures > MAX_CONSECUTIVE_POLL_TRANSIENT_ERRORS) {
      throw originalError
    }
    delayMs = nextPollDelay(delayMs, maxDelayMs)
  }

  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw originalError
    await sleep(Math.min(delayMs, remaining))
    if (Date.now() >= deadline) throw originalError

    let res: Response
    try {
      res = await fetch(`/api/rpc/result/${encodeURIComponent(rpcId)}`, {
        method: 'GET',
        credentials: 'same-origin',
      })
    } catch {
      countTransientFailure()
      continue
    }

    if (res.status === 401) {
      markUnauthorized()
      throw unauthorizedError()
    }
    if (res.status === 404) throw originalError
    if (isTransientProxyStatus(res.status)) {
      countTransientFailure()
      continue
    }
    if (!res.ok) throw new Error(`Web RPC HTTP ${res.status}`)

    let data: {
      ok?: unknown
      status?: unknown
      payload?: unknown
      error?: unknown
    }
    try {
      data = (await res.json()) as {
        ok?: unknown
        status?: unknown
        payload?: unknown
        error?: unknown
      }
    } catch {
      countTransientFailure()
      continue
    }

    if (!data || typeof data !== 'object' || data.ok !== true) {
      const message =
        data && typeof data.error === 'string'
          ? data.error
          : 'Web RPC failed'
      throw new Error(message)
    }
    if (data.status === 'done') {
      return finalizeWebRpcPayload(data.payload as WebRpcPayload)
    }
    if (data.status === 'pending') {
      transientFailures = 0
      delayMs = nextPollDelay(delayMs, maxDelayMs)
      continue
    }
    throw new Error('Invalid web RPC result response')
  }
}

async function callWebRpc(channel: string, args: unknown[]): Promise<unknown> {
  const rpcId = createRpcId()
  const body = encodeWebRpcValue({ channel, args, rpcId })
  let res: Response
  try {
    res = await fetch('/api/rpc', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (err) {
    return recoverWebRpcResult(rpcId, err)
  }
  if (res.status === 401) {
    markUnauthorized()
    throw unauthorizedError()
  }
  if (isTransientProxyStatus(res.status)) {
    return recoverWebRpcResult(
      rpcId,
      new Error(`Web RPC HTTP ${res.status}`),
    )
  }
  if (!res.ok) throw new Error(`Web RPC HTTP ${res.status}`)
  let rawText: string
  try {
    rawText = await res.text()
  } catch (err) {
    return recoverWebRpcResult(rpcId, err)
  }
  if (rawText.trim().length === 0) {
    return recoverWebRpcResult(
      rpcId,
      new Error('Web RPC stream closed before completion'),
    )
  }
  let payload: WebRpcPayload
  try {
    payload = JSON.parse(rawText) as WebRpcPayload
  } catch {
    throw new Error('Invalid web RPC response')
  }
  return finalizeWebRpcPayload(payload)
}

async function invokeClipboardRead(args: unknown[]): Promise<unknown> {
  try {
    const focused =
      typeof document === 'undefined' || typeof document.hasFocus !== 'function'
        ? true
        : document.hasFocus()
    if (
      focused &&
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.readText === 'function'
    ) {
      const text = await navigator.clipboard.readText()
      if (typeof text === 'string') return { ok: true, value: text }
    }
  } catch {
    /* fall through to server RPC */
  }
  return callWebRpc('desktopView:clipboardRead', args)
}

async function invokeClipboardWrite(args: unknown[]): Promise<unknown> {
  const first = args[0]
  const text =
    typeof first === 'string'
      ? first
      : first &&
          typeof first === 'object' &&
          typeof (first as Record<string, unknown>).text === 'string'
        ? ((first as Record<string, unknown>).text as string)
        : ''
  let wrote = false
  if (
    text &&
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text)
      wrote = true
    } catch {
      /* best effort only */
    }
  }
  try {
    return await callWebRpc('desktopView:clipboardWrite', args)
  } catch (e) {
    if (wrote) return { ok: true }
    throw e
  }
}

const LOCAL_WINDOW_CHANNELS = new Set([
  'window:minimize',
  'window:maximizeToggle',
  'window:close',
  'window:isMaximized',
  'tray:setLocale',
])

function localWindowResult(channel: string): unknown {
  if (channel === 'window:maximizeToggle' || channel === 'window:isMaximized') {
    return { ok: true, maximized: false }
  }
  return { ok: true }
}

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (LOCAL_WINDOW_CHANNELS.has(channel)) {
      return Promise.resolve(localWindowResult(channel))
    }
    if (channel === 'desktopView:clipboardRead') {
      return invokeClipboardRead(args)
    }
    if (channel === 'desktopView:clipboardWrite') {
      return invokeClipboardWrite(args)
    }
    return callWebRpc(channel, args)
  },
  send(channel: string, ...args: unknown[]): void {
    if (LOCAL_WINDOW_CHANNELS.has(channel) || channel === 'theme:set') return
    void callWebRpc(channel, args).catch(() => {
      /* fire-and-forget send */
    })
  },
  on(channel: string, listener: IpcListener): void {
    let set = ipcListeners.get(channel)
    if (!set) {
      set = new Set()
      ipcListeners.set(channel, set)
    }
    set.add(listener)
  },
  removeListener(channel: string, listener: IpcListener): void {
    const set = ipcListeners.get(channel)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) ipcListeners.delete(channel)
  },
}

export const contextBridge = {
  exposeInMainWorld(key: string, value: unknown): void {
    if (typeof window === 'undefined') return
    ;(window as unknown as Record<string, unknown>)[key] = value
  },
}

export const webUtils = {
  getPathForFile(_file: File): string {
    return ''
  },
}
