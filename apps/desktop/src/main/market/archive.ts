import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, rmSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import type { MarketArtifactFormat } from './types'

export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_EXTRACT_BYTES = 2560 * 1024 * 1024
export const MAX_EXTRACT_ENTRIES = 50_000

const ALLOWED_DOWNLOAD_HOSTS = [
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'cdn.jsdelivr.net',
]

function hostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host.endsWith('.githubusercontent.com')) return true
  for (const allowed of ALLOWED_DOWNLOAD_HOSTS) {
    if (host === allowed || host.endsWith(`.${allowed}`)) return true
  }
  return false
}

export function isAllowedDownloadUrl(rawUrl: string): boolean {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '') return false
  if (url.protocol === 'https:') return hostAllowed(url.hostname)
  if (process.env.FATIAO_MARKET_ALLOW_LOOPBACK === '1' && url.protocol === 'http:') {
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost'
  }
  return false
}

function marketError(code: string, message: string): Error & { code: string; fatiaoCode: string } {
  const err = new Error(message) as Error & { code: string; fatiaoCode: string }
  err.code = code
  err.fatiaoCode = code
  return err
}

function timeoutSignal(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

export async function downloadArtifactToFile(
  url: string,
  destPath: string,
  opts: {
    expectedSha256?: string
    maxBytes?: number
    fetchImpl?: typeof fetch
    timeoutMs?: number
  } = {},
): Promise<{ sha256: string; size: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES
  const timeoutMs = opts.timeoutMs ?? 60_000
  mkdirSync(dirname(destPath), { recursive: true })

  let currentUrl = url
  let response: Response | null = null
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedDownloadUrl(currentUrl)) {
      throw marketError('E_MARKET_URL_NOT_ALLOWED', `download url not allowed: ${currentUrl}`)
    }
    const timer = timeoutSignal(timeoutMs)
    let res: Response
    try {
      res = await fetchImpl(currentUrl, { redirect: 'manual', signal: timer.signal })
    } finally {
      timer.clear()
    }
    if (res.status >= 300 && res.status < 400) {
      try {
        await res.body?.cancel()
      } catch {
        // ignore drain errors on redirect bodies
      }
      const location = res.headers.get('location')
      if (!location) throw marketError('E_MARKET_HTTP_ERROR', `HTTP ${res.status} without location`)
      if (hop === 5) throw marketError('E_MARKET_TOO_MANY_REDIRECTS', 'too many redirects')
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }
    if (!res.ok) {
      throw marketError('E_MARKET_HTTP_ERROR', `HTTP ${res.status} for ${currentUrl}`)
    }
    response = res
    break
  }
  if (!response) throw marketError('E_MARKET_HTTP_ERROR', 'no response')

  const hash = createHash('sha256')
  let size = 0
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null
  try {
    handle = await fsp.open(destPath, 'w')
    if (!response.body) throw marketError('E_MARKET_EMPTY_RESPONSE', 'empty response body')
    const stream = Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0])
    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
      size += chunk.length
      if (size > maxBytes) {
        throw marketError('E_MARKET_TOO_LARGE', `download exceeds ${maxBytes} bytes`)
      }
      hash.update(chunk)
      await handle.write(chunk)
    }
    await handle.close()
    handle = null
  } catch (err) {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // ignore
      }
    }
    rmSync(destPath, { force: true })
    throw err
  }

  const sha256 = hash.digest('hex')
  const expected = opts.expectedSha256?.trim().toLowerCase()
  if (expected && expected !== sha256) {
    rmSync(destPath, { force: true })
    throw marketError(
      'E_MARKET_SHA256_MISMATCH',
      `sha256 mismatch: expected ${expected}, got ${sha256}`,
    )
  }
  return { sha256, size }
}

// ── Path sanitisation shared by tar/zip extractors ──────────────────────────

function sanitizeSegments(raw: string, allowEmpty = false): string[] | null {
  if (typeof raw !== 'string') return null
  if (raw.includes('\0')) return null
  if (raw.startsWith('/') || raw.startsWith('\\')) return null
  if (/^[A-Za-z]:/.test(raw)) return null
  const normalized = raw.replace(/\\/g, '/')
  const parts: string[] = []
  for (const part of normalized.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  if (parts.length === 0 && !allowEmpty) return null
  return parts
}

function isBenignMetadata(raw: string): boolean {
  const normalized = raw.replace(/\\/g, '/')
  if (normalized === 'pax_global_header') return true
  const parts = normalized.split('/').filter(Boolean)
  if (parts.includes('__MACOSX')) return true
  const base = parts[parts.length - 1] ?? ''
  return base.startsWith('._')
}

function sanitizeSubpath(raw: string): string[] | null {
  if (!raw) return []
  const parts = sanitizeSegments(raw, true)
  return parts
}

function resolveEntryTarget(
  rawPath: string,
  opts: { stripTopDir?: boolean; subpath?: string },
): { target: string; rel: string } | null {
  if (!rawPath || rawPath.includes('\0')) throw new Error('archive entry contains NUL')
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`archive entry has absolute path: ${rawPath}`)
  }
  let parts = sanitizeSegments(rawPath, true)
  if (!parts) throw new Error(`archive entry escapes root: ${rawPath}`)
  if (isBenignMetadata(rawPath)) return null

  if (opts.stripTopDir) parts = parts.slice(1)
  if (opts.subpath) {
    const sub = sanitizeSubpath(opts.subpath)
    if (!sub) throw new Error(`invalid subpath: ${opts.subpath}`)
    if (sub.length > 0) {
      if (parts.length < sub.length || parts.slice(0, sub.length).join('/') !== sub.join('/')) {
        return null
      }
      parts = parts.slice(sub.length)
    }
  }
  if (parts.length === 0) return null
  const rel = parts.join('/')
  return { rel, target: rel }
}

function assertInside(destDir: string, absPath: string): void {
  const root = resolve(destDir)
  const target = resolve(absPath)
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`archive path escapes destination: ${absPath}`)
  }
}

function safeTarget(destDir: string, rel: string): string {
  const abs = resolve(join(destDir, ...rel.split('/')))
  assertInside(destDir, abs)
  return abs
}

// ── Streaming tar.gz reader ─────────────────────────────────────────────────

class ByteReader {
  private iterator: AsyncIterator<unknown>
  private chunks: Buffer[] = []
  private offset = 0
  private available = 0
  private done = false

  constructor(stream: AsyncIterable<unknown>) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  private async pull(): Promise<boolean> {
    if (this.done) return false
    const next = await this.iterator.next()
    if (next.done) {
      this.done = true
      return false
    }
    const value = next.value
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array)
    if (buf.length > 0) {
      this.chunks.push(buf)
      this.available += buf.length
    }
    return true
  }

  async fill(n: number): Promise<boolean> {
    while (this.available < n) {
      if (!(await this.pull())) return false
    }
    return true
  }

  private takeFromFront(max: number): Buffer {
    const first = this.chunks[0]
    const len = Math.min(max, first.length - this.offset)
    const slice = first.subarray(this.offset, this.offset + len)
    this.offset += len
    this.available -= len
    if (this.offset >= first.length) {
      this.chunks.shift()
      this.offset = 0
    }
    return slice
  }

  async readExact(n: number): Promise<Buffer | null> {
    if (n === 0) return Buffer.alloc(0)
    if (!(await this.fill(n))) return null
    const out = Buffer.allocUnsafe(n)
    let written = 0
    while (written < n) {
      const slice = this.takeFromFront(n - written)
      slice.copy(out, written)
      written += slice.length
    }
    return out
  }

  async consume(n: number, sink?: (chunk: Buffer) => Promise<void> | void): Promise<void> {
    let remaining = n
    while (remaining > 0) {
      if (this.available === 0) {
        if (!(await this.pull())) throw new Error('unexpected end of archive')
      }
      const slice = this.takeFromFront(remaining)
      remaining -= slice.length
      if (sink) await sink(slice)
    }
  }

  async skip(n: number): Promise<void> {
    await this.consume(n)
  }
}

function cString(buf: Buffer): string {
  const end = buf.indexOf(0)
  return (end >= 0 ? buf.subarray(0, end) : buf).toString('utf8')
}

function parseTarNumber(buf: Buffer, label: string): number {
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) {
    throw new Error(`unsupported base-256 tar field: ${label}`)
  }
  const s = buf.toString('ascii').replace(/\0/g, '').trim()
  if (!s) return 0
  if (!/^[0-7]+$/.test(s)) throw new Error(`invalid tar ${label}: ${JSON.stringify(s)}`)
  const value = Number.parseInt(s, 8)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid tar ${label}`)
  return value
}

function parsePax(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 0
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset)
    if (sp < 0) throw new Error('invalid pax record')
    const lenText = buf.subarray(offset, sp).toString('ascii')
    if (!/^\d+$/.test(lenText)) throw new Error('invalid pax length')
    const len = Number.parseInt(lenText, 10)
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > buf.length) {
      throw new Error('invalid pax record length')
    }
    const record = buf
      .subarray(sp + 1, offset + len)
      .toString('utf8')
      .replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    offset += len
  }
  return out
}

export async function extractTarGzSafe(
  tarGzPath: string,
  destDir: string,
  opts: {
    stripTopDir?: boolean
    subpath?: string
    maxBytes?: number
    maxEntries?: number
  } = {},
): Promise<void> {
  const maxBytes = opts.maxBytes ?? MAX_EXTRACT_BYTES
  const maxEntries = opts.maxEntries ?? MAX_EXTRACT_ENTRIES
  mkdirSync(destDir, { recursive: true })

  const fileStream = createReadStream(tarGzPath)
  const gunzip = createGunzip()
  fileStream.on('error', (err) => gunzip.destroy(err))
  fileStream.pipe(gunzip)
  const reader = new ByteReader(gunzip)
  let totalBytes = 0
  let entries = 0
  let pendingPax: Record<string, string> = {}
  let globalPax: Record<string, string> = {}
  let pendingLongName: string | null = null

  try {
    while (true) {
      let header: Buffer | null
      try {
        header = await reader.readExact(512)
      } catch (err) {
        throw new Error(`tar read failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!header) break
      if (header.every((b) => b === 0)) break

      const nameField = cString(header.subarray(0, 100))
      const prefixField = cString(header.subarray(345, 500))
      const mode = parseTarNumber(header.subarray(100, 108), 'mode')
      const headerSize = parseTarNumber(header.subarray(124, 136), 'size')
      const typeflag = String.fromCharCode(header[156] || 0)
      const headerName = prefixField ? `${prefixField}/${nameField}` : nameField

      // Metadata entries applying to following entry.
      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
        if (headerSize > 16 * 1024 * 1024) throw new Error('tar metadata entry too large')
        const payload = await reader.readExact(headerSize)
        if (!payload) throw new Error('truncated tar metadata entry')
        const pad = (512 - (headerSize % 512)) % 512
        if (pad > 0) await reader.skip(pad)
        if (typeflag === 'x') {
          pendingPax = { ...pendingPax, ...parsePax(payload) }
        } else if (typeflag === 'g') {
          globalPax = { ...globalPax, ...parsePax(payload) }
        } else if (typeflag === 'L') {
          pendingLongName = payload.toString('utf8').replace(/\0+$/, '')
        }
        // 'K' is a long link name; the link entry itself is rejected below.
        continue
      }

      const entryPax = { ...globalPax, ...pendingPax }
      pendingPax = {}
      let size = headerSize
      if (entryPax.size !== undefined) {
        if (!/^\d+$/.test(entryPax.size)) throw new Error('invalid pax size')
        size = Number.parseInt(entryPax.size, 10)
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid pax size')
      }
      const rawName = pendingLongName ?? entryPax.path ?? headerName
      pendingLongName = null

      if (typeflag === '2') throw new Error(`symlink entry rejected: ${rawName}`)
      if (typeflag === '1') throw new Error(`hardlink entry rejected: ${rawName}`)
      if (typeflag === '3' || typeflag === '4') throw new Error(`device entry rejected: ${rawName}`)
      if (typeflag === '6') throw new Error(`fifo entry rejected: ${rawName}`)
      if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '5' && typeflag !== '7') {
        throw new Error(`unsupported tar entry type ${JSON.stringify(typeflag)}: ${rawName}`)
      }

      entries++
      if (entries > maxEntries) throw new Error(`archive exceeds ${maxEntries} entries`)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid tar entry size')
      if (typeflag !== '5') {
        totalBytes += size
        if (totalBytes > maxBytes) throw new Error(`archive exceeds ${maxBytes} extracted bytes`)
      }

      const mapped = resolveEntryTarget(rawName, {
        stripTopDir: opts.stripTopDir,
        subpath: opts.subpath,
      })
      if (!mapped) {
        await reader.skip(size)
        const pad = (512 - (size % 512)) % 512
        if (pad > 0) await reader.skip(pad)
        continue
      }
      const target = safeTarget(destDir, mapped.rel)

      if (typeflag === '5') {
        mkdirSync(target, { recursive: true })
        await reader.skip(size)
        const pad = (512 - (size % 512)) % 512
        if (pad > 0) await reader.skip(pad)
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      const fh = await fsp.open(target, 'w')
      try {
        let written = 0
        await reader.consume(size, async (chunk) => {
          written += chunk.length
          if (written > size) throw new Error('tar entry size overflow')
          await fh.write(chunk)
        })
      } finally {
        await fh.close()
      }
      const pad = (512 - (size % 512)) % 512
      if (pad > 0) await reader.skip(pad)
      if (process.platform !== 'win32' && (mode & 0o111) !== 0) {
        await fsp.chmod(target, 0o755)
      }
    }
  } finally {
    try {
      fileStream.destroy()
    } catch {
      // ignore
    }
    try {
      gunzip.destroy()
    } catch {
      // ignore
    }
  }
}

// ── ZIP reader ──────────────────────────────────────────────────────────────

export async function extractZipSafe(
  zipPath: string,
  destDir: string,
  opts: {
    stripTopDir?: boolean
    subpath?: string
    maxBytes?: number
    maxEntries?: number
  } = {},
): Promise<void> {
  const maxBytes = opts.maxBytes ?? MAX_EXTRACT_BYTES
  const maxEntries = opts.maxEntries ?? MAX_EXTRACT_ENTRIES
  mkdirSync(destDir, { recursive: true })
  const mod = (await import('jszip')) as unknown as { default?: unknown }
  const JSZip = (mod.default ?? mod) as {
    loadAsync: (data: Buffer) => Promise<{ files: Record<string, ZipEntry> }>
  }
  type ZipEntry = {
    name: string
    dir: boolean
    unixPermissions?: number | null
    externalFileAttributes?: number | null
    _data?: { uncompressedSize?: number }
    async: (type: 'nodebuffer') => Promise<Buffer>
  }
  const zip = await JSZip.loadAsync(await fsp.readFile(zipPath))
  const entries = Object.values(zip.files)
  let count = 0
  let totalBytes = 0
  let declaredTotal = 0
  for (const entry of entries) {
    if (entry.dir) continue
    const declared = entry._data?.uncompressedSize
    if (typeof declared === 'number' && Number.isFinite(declared) && declared > 0) {
      declaredTotal += declared
      if (declaredTotal > maxBytes) throw new Error(`archive exceeds ${maxBytes} extracted bytes`)
    }
  }

  for (const entry of entries) {
    const rawName = entry.name
    if (rawName.includes('\0')) throw new Error('archive entry contains NUL')
    if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
      throw new Error(`archive entry has absolute path: ${rawName}`)
    }
    if (!sanitizeSegments(rawName, true)) {
      throw new Error(`archive entry escapes root: ${rawName}`)
    }
    const unix = typeof entry.unixPermissions === 'number' ? entry.unixPermissions : 0
    const ext = typeof entry.externalFileAttributes === 'number' ? entry.externalFileAttributes : 0
    if ((unix & 0o170000) === 0o120000 || ((ext >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`symlink entry rejected: ${rawName}`)
    }
    if (isBenignMetadata(rawName)) continue

    const mapped = resolveEntryTarget(rawName, {
      stripTopDir: opts.stripTopDir,
      subpath: opts.subpath,
    })
    if (!mapped) continue
    const target = safeTarget(destDir, mapped.rel)

    count++
    if (count > maxEntries) throw new Error(`archive exceeds ${maxEntries} entries`)

    if (entry.dir) {
      mkdirSync(target, { recursive: true })
      continue
    }
    const buf = await entry.async('nodebuffer')
    totalBytes += buf.length
    if (totalBytes > maxBytes) throw new Error(`archive exceeds ${maxBytes} extracted bytes`)
    mkdirSync(dirname(target), { recursive: true })
    await fsp.writeFile(target, buf)
    if (process.platform !== 'win32' && ((unix || (ext >>> 16)) & 0o111) !== 0) {
      await fsp.chmod(target, 0o755)
    }
  }
}

export async function extractArchiveSafe(
  archivePath: string,
  format: MarketArtifactFormat,
  destDir: string,
  opts: {
    stripTopDir?: boolean
    subpath?: string
    maxBytes?: number
    maxEntries?: number
  } = {},
): Promise<void> {
  if (format === 'tar.gz') return extractTarGzSafe(archivePath, destDir, opts)
  if (format === 'zip') return extractZipSafe(archivePath, destDir, opts)
  throw new Error(`unsupported archive format: ${String(format)}`)
}

