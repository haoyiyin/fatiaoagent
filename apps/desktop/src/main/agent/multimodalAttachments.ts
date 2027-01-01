/**
 * Native multimodal attachment encoding for outbound provider requests.
 *
 * Chat attachments are persisted as files under the session directory and
 * referenced in the user turn by a small host-generated `[附件] ...` note.
 * Persisting base64 blobs in the session transcript would bloat JSONL history
 * and re-bill media on every turn, so this module encodes the referenced bytes
 * into the *outgoing* provider payload only, inside pi's
 * `before_provider_request` hook, and only when the active model declares
 * support via `compat.inputModalities`.
 *
 * Pure Node (no Electron imports): bundled into both the in-process agent seat
 * (`piSession.ts`) and the sandboxed worker (`sandbox/agentWorker.ts`).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { extname } from 'path'
import { resolveInsideSessionDir } from './attachmentContext'

/** Leaves at least 1 MiB headroom under the Fatiao AI gateway 20 MiB hard limit. */
export const MAX_MULTIMODAL_REQUEST_JSON_BYTES = 19 * 1024 * 1024
/** 14 MiB raw bytes encode to ~18.7 MiB of base64. */
export const MAX_MULTIMODAL_SINGLE_FILE_RAW_BYTES = 14 * 1024 * 1024

export type InputModality = 'text' | 'image' | 'audio' | 'video' | 'pdf'
export type AttachmentModality = 'audio' | 'video' | 'pdf'

const VALID_MODALITIES: ReadonlySet<string> = new Set(['text', 'image', 'audio', 'video', 'pdf'])
const MEDIA_MODALITIES: readonly AttachmentModality[] = ['audio', 'video', 'pdf']

interface MediaDescriptor {
  modality: AttachmentModality
  mimeType: string
  /** Required for OpenAI `input_audio` parts. */
  format?: string
}

const AUDIO_EXTENSIONS: Readonly<Record<string, { format: string; mimeType: string }>> = {
  '.wav': { format: 'wav', mimeType: 'audio/wav' },
  '.mp3': { format: 'mp3', mimeType: 'audio/mpeg' },
  '.ogg': { format: 'ogg', mimeType: 'audio/ogg' },
  '.oga': { format: 'ogg', mimeType: 'audio/ogg' },
  '.flac': { format: 'flac', mimeType: 'audio/flac' },
  '.aac': { format: 'aac', mimeType: 'audio/aac' },
  '.m4a': { format: 'm4a', mimeType: 'audio/mp4' },
  '.opus': { format: 'opus', mimeType: 'audio/opus' },
}

const VIDEO_EXTENSIONS: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  // Fatiao AI gateway `allowedVideoMIMESubtypes` expects `video/avi`.
  '.avi': 'video/avi',
  '.3gp': 'video/3gpp',
  '.3gpp': 'video/3gpp',
  '.wmv': 'video/wmv',
  '.flv': 'video/flv',
}

const WEBM_VIDEO_CODEC_IDS = ['V_VP8', 'V_VP9', 'V_AV1', 'V_MPEG4', 'V_THEORA']

const ATTACHMENT_NOTE_PREFIX = '[附件] '
const ATTACHMENT_NOTE_SUFFIX = ', (?:(?:\\d+|\\?) bytes)\\) — 可用 read 工具按相对路径读取'
const ATTACHMENT_NOTE_SUFFIX_RE = new RegExp(ATTACHMENT_NOTE_SUFFIX + '$')
const READ_HINT_SUFFIX = '— 可用 read 工具按相对路径读取'

const SENT_NOTE = '— 已以原生多模态附件随本消息发送，请直接理解内容，无需用 read 工具读取二进制文件'
const FILE_TOO_LARGE_NOTE = '— 文件体积超过 14 MiB 原生多模态发送上限，未内联发送'
const REQUEST_TOO_LARGE_NOTE = '— 超过单次请求多模态内联上限，未内联发送'

type WireFormat = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Resolve the active model's declared input modalities from
 * `compat.inputModalities`. Absent or non-multimodal declarations return a set
 * without `audio` / `video` / `pdf`, making the extension a strict no-op.
 */
export function resolveModelInputModalities(model: unknown): ReadonlySet<InputModality> {
  const raw = (model as { compat?: { inputModalities?: unknown } } | null | undefined)?.compat
    ?.inputModalities
  if (!Array.isArray(raw)) return new Set<InputModality>()
  const values = new Set<InputModality>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const normalized = item.trim().toLowerCase()
    if (VALID_MODALITIES.has(normalized)) values.add(normalized as InputModality)
  }
  const hasMedia = MEDIA_MODALITIES.some((m) => values.has(m))
  return hasMedia ? values : new Set<InputModality>()
}

export interface AttachmentRef {
  rawLine: string
  name: string
  relPath: string
  absPath: string
}

function resolveExistingRegularFile(sessionDir: string, relPath: string): string | null {
  const resolved = resolveInsideSessionDir(sessionDir, relPath)
  if (!resolved) return null
  try {
    if (!existsSync(resolved)) return null
    if (!statSync(resolved).isFile()) return null
    return resolved
  } catch {
    return null
  }
}

/**
 * Scan host-generated attachment notes (`buildAttachmentContext`) and resolve
 * each referenced path strictly inside `sessionDir`.
 *
 * Filenames may contain ` (` (e.g. `clip (1).mp3`), so every ` (` split point
 * is tried: the name/path-consistent split wins, otherwise the first split
 * that resolves to a real regular file inside the session jail.
 */
export function extractAttachmentRefsFromText(text: string, sessionDir: string): AttachmentRef[] {
  if (!text || !sessionDir) return []
  const seen = new Set<string>()
  const out: AttachmentRef[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.startsWith(ATTACHMENT_NOTE_PREFIX)) continue
    const body = rawLine.slice(ATTACHMENT_NOTE_PREFIX.length)
    if (!ATTACHMENT_NOTE_SUFFIX_RE.test(body)) continue
    const residual = body.replace(ATTACHMENT_NOTE_SUFFIX_RE, '')
    if (!residual) continue

    const candidates: Array<{ name: string; relPath: string }> = []
    let searchFrom = 0
    while (searchFrom <= residual.length) {
      const idx = residual.indexOf(' (', searchFrom)
      if (idx < 0) break
      const name = residual.slice(0, idx)
      const relPath = residual.slice(idx + 2)
      if (name && relPath) candidates.push({ name, relPath })
      searchFrom = idx + 2
    }
    if (candidates.length === 0) continue

    const norm = (p: string): string => p.replace(/\\/g, '/')
    let chosen: (AttachmentRef & { absPath: string }) | null = null
    for (const candidate of candidates) {
      const relNorm = norm(candidate.relPath)
      const nameNorm = norm(candidate.name)
      const consistent =
        candidate.relPath === candidate.name ||
        relNorm.endsWith('/' + nameNorm) ||
        candidate.relPath.endsWith('/' + candidate.name)
      if (!consistent) continue
      const absPath = resolveExistingRegularFile(sessionDir, candidate.relPath)
      if (!absPath) continue
      chosen = { rawLine, name: candidate.name, relPath: candidate.relPath, absPath }
      break
    }
    if (!chosen) {
      for (const candidate of candidates) {
        const absPath = resolveExistingRegularFile(sessionDir, candidate.relPath)
        if (!absPath) continue
        chosen = { rawLine, name: candidate.name, relPath: candidate.relPath, absPath }
        break
      }
    }
    if (!chosen) continue
    if (seen.has(chosen.absPath)) continue
    seen.add(chosen.absPath)
    out.push(chosen)
  }
  return out
}

function websmLooksLikeVideo(absPath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(absPath, 'r')
    const header = Buffer.alloc(8192)
    const read = readSync(fd, header, 0, header.length, 0)
    if (read <= 0) return false
    const slice = header.subarray(0, read)
    return WEBM_VIDEO_CODEC_IDS.some((id) => slice.includes(Buffer.from(id, 'ascii')))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
  }
}

function describeMedia(name: string, relPath: string, absPath: string): MediaDescriptor | null {
  let ext = extname(name).toLowerCase()
  if (!ext) ext = extname(relPath).toLowerCase()
  if (ext === '.pdf') {
    return { modality: 'pdf', mimeType: 'application/pdf' }
  }
  const audio = AUDIO_EXTENSIONS[ext]
  if (audio) {
    return { modality: 'audio', format: audio.format, mimeType: audio.mimeType }
  }
  if (ext === '.webm') {
    if (websmLooksLikeVideo(absPath)) {
      return { modality: 'video', mimeType: 'video/webm' }
    }
    return { modality: 'audio', format: 'webm', mimeType: 'audio/webm' }
  }
  const videoMime = VIDEO_EXTENSIONS[ext]
  if (videoMime) {
    return { modality: 'video', mimeType: videoMime }
  }
  return null
}

function formatSupportsMedia(format: WireFormat, modality: AttachmentModality): boolean {
  if (format === 'anthropic-messages') {
    // Fatiao AI Phase 1 /v1/messages rejects audio blocks.
    return modality === 'pdf' || modality === 'video'
  }
  if (format === 'openai-responses') {
    // Phase 1 /v1/responses supports audio and PDF only.
    return modality === 'audio' || modality === 'pdf'
  }
  return true
}

function replaceHintLine(rawLine: string, note: string): string {
  if (!rawLine.endsWith(READ_HINT_SUFFIX)) return rawLine
  return rawLine.slice(0, -READ_HINT_SUFFIX.length) + note
}

function applyLineReplacements(text: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return text
  let out = text
  for (const [rawLine, nextLine] of replacements) {
    if (rawLine === nextLine) continue
    if (out.includes(rawLine)) out = out.split(rawLine).join(nextLine)
  }
  return out
}

function buildMediaPart(
  format: WireFormat,
  media: MediaDescriptor,
  name: string,
  b64: string,
): JsonObject | null {
  if (format === 'openai-completions') {
    if (media.modality === 'audio') {
      return {
        type: 'input_audio',
        input_audio: { data: b64, format: media.format ?? 'wav' },
      }
    }
    if (media.modality === 'video') {
      return {
        type: 'video_url',
        video_url: { url: `data:${media.mimeType};base64,${b64}` },
      }
    }
    return {
      type: 'file',
      file: { filename: name, file_data: `data:application/pdf;base64,${b64}` },
    }
  }
  if (format === 'openai-responses') {
    if (media.modality === 'audio') {
      return {
        type: 'input_audio',
        input_audio: { data: b64, format: media.format ?? 'wav' },
      }
    }
    if (media.modality === 'pdf') {
      return {
        type: 'input_file',
        filename: name,
        file_data: `data:application/pdf;base64,${b64}`,
      }
    }
    return null
  }
  if (media.modality === 'pdf') {
    return {
      type: 'document',
      title: name,
      source: { type: 'base64', media_type: 'application/pdf', data: b64 },
    }
  }
  if (media.modality === 'video') {
    return {
      type: 'video',
      source: { type: 'base64', media_type: media.mimeType, data: b64 },
    }
  }
  return null
}

function collectMessageTexts(message: JsonObject): string[] {
  const content = message.content
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const part of content) {
    if (isObject(part) && typeof part.text === 'string') texts.push(part.text)
  }
  return texts
}

function rebuildContent(
  originalContent: unknown,
  updatedTexts: string[],
  mediaParts: JsonObject[],
): unknown {
  if (typeof originalContent === 'string') {
    const updated = updatedTexts.length > 0 ? updatedTexts[0] : originalContent
    return [{ type: 'text', text: updated }, ...mediaParts]
  }
  if (Array.isArray(originalContent)) {
    let textIndex = 0
    const nextParts = originalContent.map((part) => {
      if (isObject(part) && typeof part.text === 'string') {
        const text = updatedTexts[textIndex] ?? part.text
        textIndex += 1
        return { ...part, text }
      }
      return part
    })
    return [...nextParts, ...mediaParts]
  }
  return [...mediaParts]
}

function updateTextsForReplacements(
  texts: string[],
  replacements: ReadonlyMap<string, string>,
): string[] {
  return texts.map((text) => applyLineReplacements(text, replacements))
}

function transformMessage(
  message: JsonObject,
  format: WireFormat,
  supported: ReadonlySet<InputModality>,
  sessionCwd: string,
  maxPayloadBytes: number,
  maxSingleFileBytes: number,
  baselinePayloadBytes: number,
): { message: JsonObject; changed: boolean } {
  const texts = collectMessageTexts(message)
  if (texts.length === 0) return { message, changed: false }
  const refs = extractAttachmentRefsFromText(texts.join('\n'), sessionCwd)
  if (refs.length === 0) return { message, changed: false }

  const replacements = new Map<string, string>()
  const mediaParts: JsonObject[] = []
  let runningPayloadBytes = baselinePayloadBytes
  let changed = false

  for (const ref of refs) {
    const media = describeMedia(ref.name, ref.relPath, ref.absPath)
    if (!media) continue
    if (!supported.has(media.modality)) continue
    if (!formatSupportsMedia(format, media.modality)) continue

    let size: number
    try {
      size = statSync(ref.absPath).size
    } catch {
      continue
    }
    if (size <= 0 || size > maxSingleFileBytes) {
      replacements.set(ref.rawLine, replaceHintLine(ref.rawLine, FILE_TOO_LARGE_NOTE))
      changed = true
      continue
    }
    const estimatedOverhead = Math.ceil(size / 3) * 4 + 256
    if (runningPayloadBytes + estimatedOverhead > maxPayloadBytes) {
      replacements.set(ref.rawLine, replaceHintLine(ref.rawLine, REQUEST_TOO_LARGE_NOTE))
      changed = true
      continue
    }

    let bytes: Buffer
    try {
      bytes = readFileSync(ref.absPath)
    } catch {
      continue
    }
    if (bytes.length <= 0 || bytes.length > maxSingleFileBytes) {
      replacements.set(ref.rawLine, replaceHintLine(ref.rawLine, FILE_TOO_LARGE_NOTE))
      changed = true
      continue
    }
    const actualOverhead = Math.ceil(bytes.length / 3) * 4 + 256
    if (runningPayloadBytes + actualOverhead > maxPayloadBytes) {
      replacements.set(ref.rawLine, replaceHintLine(ref.rawLine, REQUEST_TOO_LARGE_NOTE))
      changed = true
      continue
    }

    const part = buildMediaPart(format, media, ref.name, bytes.toString('base64'))
    if (!part) continue
    mediaParts.push(part)
    replacements.set(ref.rawLine, replaceHintLine(ref.rawLine, SENT_NOTE))
    runningPayloadBytes += Buffer.byteLength(JSON.stringify(part), 'utf8') + 2
    changed = true
  }

  if (!changed) return { message, changed: false }
  const updatedTexts = updateTextsForReplacements(texts, replacements)
  return {
    message: {
      ...message,
      content: rebuildContent(message.content, updatedTexts, mediaParts),
    },
    changed: true,
  }
}

function lastUserIndex(list: unknown[]): number {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]
    if (isObject(item) && item.role === 'user') return i
  }
  return -1
}

/**
 * Encode supported audio / video / PDF attachment references into the outgoing
 * provider payload. Pure: never mutates the input payload; returns the original
 * reference untouched when the model is not multimodal-attachment capable or
 * nothing changed.
 */
export function injectMultimodalAttachmentsIntoPayload(
  payload: unknown,
  opts: {
    sessionCwd: string
    model: unknown
    maxPayloadBytes?: number
    maxSingleFileBytes?: number
  },
): unknown {
  if (!isObject(payload)) return payload
  const supported = resolveModelInputModalities(opts.model)
  if (!MEDIA_MODALITIES.some((m) => supported.has(m))) return payload

  const api =
    isObject(opts.model) && typeof opts.model.api === 'string' ? opts.model.api : undefined

  let format: WireFormat | null = null
  if (api === 'anthropic-messages' && Array.isArray(payload.messages)) {
    format = 'anthropic-messages'
  } else if (api === 'openai-responses' && Array.isArray(payload.input)) {
    format = 'openai-responses'
  } else if (
    (api === 'openai-completions' || (api !== 'anthropic-messages' && api !== 'openai-responses')) &&
    Array.isArray(payload.messages)
  ) {
    format = 'openai-completions'
  }
  if (!format) return payload

  const maxPayloadBytes = opts.maxPayloadBytes ?? MAX_MULTIMODAL_REQUEST_JSON_BYTES
  const maxSingleFileBytes = opts.maxSingleFileBytes ?? MAX_MULTIMODAL_SINGLE_FILE_RAW_BYTES
  const baselinePayloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')

  if (format === 'openai-responses') {
    const list = payload.input as unknown[]
    const idx = lastUserIndex(list)
    if (idx < 0 || !isObject(list[idx])) return payload
    const result = transformMessage(
      list[idx] as JsonObject,
      format,
      supported,
      opts.sessionCwd,
      maxPayloadBytes,
      maxSingleFileBytes,
      baselinePayloadBytes,
    )
    if (!result.changed) return payload
    const nextInput = list.slice()
    nextInput[idx] = result.message
    return { ...payload, input: nextInput }
  }

  const list = payload.messages as unknown[]
  const idx = lastUserIndex(list)
  if (idx < 0 || !isObject(list[idx])) return payload
  const result = transformMessage(
    list[idx] as JsonObject,
    format,
    supported,
    opts.sessionCwd,
    maxPayloadBytes,
    maxSingleFileBytes,
    baselinePayloadBytes,
  )
  if (!result.changed) return payload
  const nextMessages = list.slice()
  nextMessages[idx] = result.message
  return { ...payload, messages: nextMessages }
}

/**
 * pi extension factory registering the `before_provider_request` hook.
 * Live model and cwd are resolved at hook time so a resident session reusing
 * the first run's factories never captures stale values.
 */
export function createMultimodalAttachmentExtension(deps: {
  sessionCwd: () => string
  model?: (ctx: unknown) => unknown
}): (pi: any) => void {
  return (pi: any) => {
    if (!pi || typeof pi.on !== 'function') return
    pi.on('before_provider_request', (event: unknown, ctx: unknown) => {
      try {
        const payload = (event as { payload?: unknown } | null | undefined)?.payload
        const model =
          (ctx as { model?: unknown } | null | undefined)?.model ?? deps.model?.(ctx)
        const sessionCwd = deps.sessionCwd()
        return injectMultimodalAttachmentsIntoPayload(payload, { sessionCwd, model })
      } catch {
        return undefined
      }
    })
  }
}
