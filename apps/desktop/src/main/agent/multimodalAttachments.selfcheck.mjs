/**
 * multimodalAttachments.selfcheck.mjs — native multimodal attachment encoding.
 *
 * run: node --import tsx apps/desktop/src/main/agent/multimodalAttachments.selfcheck.mjs
 *
 * Gate for the `before_provider_request` encoder: audio / video / PDF attached
 * through the composer are inlined into the outgoing provider payload only when
 * the active model declares `compat.inputModalities`, without mutating the
 * payload, persisting base64 in session JSONL, or touching non-multimodal /
 * third-party providers.
 */
import { strict as assert } from 'node:assert'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_MULTIMODAL_REQUEST_JSON_BYTES,
  MAX_MULTIMODAL_SINGLE_FILE_RAW_BYTES,
  createMultimodalAttachmentExtension,
  extractAttachmentRefsFromText,
  injectMultimodalAttachmentsIntoPayload,
  resolveModelInputModalities,
} from './multimodalAttachments.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
let passed = 0

const FULL_MODALITIES = ['text', 'image', 'audio', 'video', 'pdf']
const model = (api, inputModalities = FULL_MODALITIES) => ({
  id: 'gemini-4-neon',
  api,
  compat: inputModalities === undefined ? undefined : { inputModalities },
})

const attachmentNote = (sessionDir, name, relPath) => {
  const abs = join(sessionDir, relPath)
  return `[附件] ${name} (${relPath}, ${statSync(abs).size} bytes) — 可用 read 工具按相对路径读取`
}
const userMessage = (text) => ({ role: 'user', content: text })

function findParts(payload, format = 'chat') {
  const list = format === 'responses' ? payload.input : payload.messages
  const msg = list[list.length - 1]
  return msg.content
}

function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-mm-attachments-'))
  try {
    const sessionDir = join(tmp, 'session')
    const uploads = join(sessionDir, 'uploads')
    mkdirSync(uploads, { recursive: true })

    const write = (relPath, bytes) => {
      const abs = join(sessionDir, relPath)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, bytes)
      return abs
    }

    const wavBytes = Buffer.from('RIFFwav-bytes')
    const mp3Bytes = Buffer.from('mp3-bytes')
    const opusBytes = Buffer.from('opus-bytes')
    const webmAudioBytes = Buffer.from('webm-audio-no-codec')
    const mp4Bytes = Buffer.from('mp4-bytes')
    const movBytes = Buffer.from('mov-bytes')
    const aviBytes = Buffer.from('avi-bytes')
    const webmVideoBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('...V_VP9...')])
    const pdfBytes = Buffer.from('%PDF-1.4 fake-pdf-bytes')
    const clipBytes = Buffer.from('clip-bytes')

    write('uploads/a.wav', wavBytes)
    write('uploads/b.mp3', mp3Bytes)
    write('uploads/c.opus', opusBytes)
    write('uploads/d.webm', webmAudioBytes)
    write('uploads/e.mp4', mp4Bytes)
    write('uploads/f.mov', movBytes)
    write('uploads/g.avi', aviBytes)
    write('uploads/h.webm', webmVideoBytes)
    write('uploads/doc.pdf', pdfBytes)
    write('uploads/clip (1).mp3', clipBytes)

    // ── resolveModelInputModalities ───────────────────────────────────────
    assert.deepEqual([...resolveModelInputModalities(model('openai-completions'))].sort(), [...FULL_MODALITIES].sort())
    assert.equal(resolveModelInputModalities({}).size, 0)
    assert.equal(resolveModelInputModalities({ compat: { inputModalities: ['text', 'image'] } }).size, 0)
    assert.equal(resolveModelInputModalities({ compat: { inputModalities: 'audio' } }).size, 0)
    assert.ok(resolveModelInputModalities({ compat: { inputModalities: [' AUDIO ', 'pdf'] } }).has('audio'))
    passed += 1

    // ── audio on openai-completions ───────────────────────────────────────
    {
      const notes = [
        attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav'),
        attachmentNote(sessionDir, 'b.mp3', 'uploads/b.mp3'),
        attachmentNote(sessionDir, 'c.opus', 'uploads/c.opus'),
        attachmentNote(sessionDir, 'd.webm', 'uploads/d.webm'),
      ].join('\n')
      const payload = { messages: [userMessage(`please listen\n${notes}`)] }
      const beforeJson = JSON.stringify(payload)
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      assert.notEqual(out, payload, 'payload is cloned, not mutated')
      assert.equal(JSON.stringify(payload), beforeJson, 'input payload object is untouched')
      const parts = findParts(out)
      assert.ok(Array.isArray(parts), 'content normalized to array')
      const audioParts = parts.filter((p) => p.type === 'input_audio')
      assert.equal(audioParts.length, 4, 'four audio parts encoded')
      assert.deepEqual(audioParts.map((p) => p.input_audio.format), ['wav', 'mp3', 'opus', 'webm'])
      assert.equal(audioParts[0].input_audio.data, wavBytes.toString('base64'))
      assert.equal(audioParts[1].input_audio.data, mp3Bytes.toString('base64'))
      const text = parts.find((p) => p.type === 'text').text
      assert.ok(text.includes('已以原生多模态附件随本消息发送'), 'outgoing hint rewritten')
      assert.ok(!text.includes('可用 read 工具按相对路径读取'), 'old read hint removed')
      passed += 1
    }

    // ── video on openai-completions (incl. .avi and .webm header sniff) ────
    {
      const notes = [
        attachmentNote(sessionDir, 'e.mp4', 'uploads/e.mp4'),
        attachmentNote(sessionDir, 'f.mov', 'uploads/f.mov'),
        attachmentNote(sessionDir, 'g.avi', 'uploads/g.avi'),
        attachmentNote(sessionDir, 'h.webm', 'uploads/h.webm'),
      ].join('\n')
      const payload = { messages: [userMessage(notes)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      const parts = findParts(out)
      const videoParts = parts.filter((p) => p.type === 'video_url')
      assert.equal(videoParts.length, 4, 'four video parts encoded')
      assert.ok(videoParts[0].video_url.url.startsWith(`data:video/mp4;base64,${mp4Bytes.toString('base64')}`))
      assert.ok(videoParts[1].video_url.url.startsWith('data:video/quicktime;base64,'))
      assert.ok(
        videoParts[2].video_url.url.startsWith(`data:video/avi;base64,${aviBytes.toString('base64')}`),
        '.avi emits video/avi (gateway allowlist), never video/x-msvideo',
      )
      assert.ok(videoParts[3].video_url.url.startsWith(`data:video/webm;base64,${webmVideoBytes.toString('base64')}`))
      passed += 1
    }

    // ── pdf on openai-completions ──────────────────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'doc.pdf', 'uploads/doc.pdf')
      const payload = { messages: [userMessage(note)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      const parts = findParts(out)
      const filePart = parts.find((p) => p.type === 'file')
      assert.ok(filePart, 'pdf encoded as file part')
      assert.equal(filePart.file.filename, 'doc.pdf')
      assert.equal(filePart.file.file_data, `data:application/pdf;base64,${pdfBytes.toString('base64')}`)
      passed += 1
    }

    // ── filenames containing parentheses ───────────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'clip (1).mp3', 'uploads/clip (1).mp3')
      const refs = extractAttachmentRefsFromText(note, sessionDir)
      assert.equal(refs.length, 1)
      assert.equal(refs[0].name, 'clip (1).mp3')
      assert.equal(refs[0].relPath, 'uploads/clip (1).mp3')
      const payload = { messages: [userMessage(note)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      const audio = findParts(out).find((p) => p.type === 'input_audio')
      assert.ok(audio, 'parenthesised filename encoded')
      assert.equal(audio.input_audio.data, clipBytes.toString('base64'))
      passed += 1
    }

    // ── traversal / symlink escape rejected ────────────────────────────────
    {
      const outside = join(tmp, 'outside.mp3')
      writeFileSync(outside, Buffer.from('secret-outside'))
      try {
        symlinkSync(outside, join(uploads, 'link.mp3'))
      } catch {
        // symlink creation may be unavailable on some platforms; lexical test still runs
      }
      const traversalNote = `[附件] outside.mp3 (../outside.mp3, 14 bytes) — 可用 read 工具按相对路径读取`
      const symlinkNote = attachmentNote(sessionDir, 'link.mp3', 'uploads/link.mp3')
      const payload = { messages: [userMessage(`${traversalNote}\n${symlinkNote}`)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      assert.equal(out, payload, 'traversal and symlink escapes return original payload untouched')
      passed += 1
    }

    // ── non-multimodal models are strict no-ops ────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const payload = { messages: [userMessage(note)] }
      const noCompat = { id: 'gpt-4o', api: 'openai-completions' }
      assert.equal(
        injectMultimodalAttachmentsIntoPayload(payload, { sessionCwd: sessionDir, model: noCompat }),
        payload,
      )
      const textImageOnly = model('openai-completions', ['text', 'image'])
      assert.equal(
        injectMultimodalAttachmentsIntoPayload(payload, { sessionCwd: sessionDir, model: textImageOnly }),
        payload,
      )
      passed += 1
    }

    // ── multi-turn: only latest user turn gets media; tool loop still gets it
    {
      const olderNote = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const latestNote = attachmentNote(sessionDir, 'b.mp3', 'uploads/b.mp3')
      const payload = {
        messages: [
          userMessage(olderNote),
          { role: 'assistant', content: 'ok' },
          userMessage(latestNote),
        ],
      }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      assert.equal(out.messages[0], payload.messages[0], 'earlier user turn is not re-uploaded')
      assert.equal(typeof out.messages[0].content, 'string', 'earlier content shape untouched')
      const latestParts = out.messages[2].content
      assert.ok(Array.isArray(latestParts) && latestParts.some((p) => p.type === 'input_audio'))

      const toolLoopPayload = {
        messages: [
          userMessage(latestNote),
          { role: 'assistant', content: 'calling tool' },
          { role: 'tool', content: 'result' },
        ],
      }
      const toolOut = injectMultimodalAttachmentsIntoPayload(toolLoopPayload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      const toolParts = toolOut.messages[0].content
      assert.ok(Array.isArray(toolParts) && toolParts.some((p) => p.type === 'input_audio'), 'tool loop keeps media attached')
      passed += 1
    }

    // ── existing array content parts preserved ─────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const payload = {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'hello' },
              { type: 'text', text: note },
            ],
          },
        ],
      }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
      })
      const parts = out.messages[0].content
      assert.equal(parts[0].text, 'hello', 'unrelated text part preserved')
      assert.ok(parts[1].text.includes('已以原生多模态附件随本消息发送'))
      assert.ok(parts.some((p) => p.type === 'input_audio'))
      passed += 1
    }

    // ── single-file size budget ────────────────────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const payload = { messages: [userMessage(note)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
        maxSingleFileBytes: 4,
      })
      assert.notEqual(out, payload, 'omission note is an outgoing text change')
      const parts = out.messages[0].content
      assert.ok(!parts.some((p) => p.type === 'input_audio'), 'oversized file not inlined')
      const text = parts[0].text
      assert.ok(text.includes('文件体积超过 14 MiB 原生多模态发送上限，未内联发送'))
      assert.ok(!text.includes('可用 read 工具按相对路径读取'))
      passed += 1
    }

    // ── total payload budget ───────────────────────────────────────────────
    {
      const note = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const payload = { messages: [userMessage(note)] }
      const baseline = Buffer.byteLength(JSON.stringify(payload), 'utf8')
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-completions'),
        maxPayloadBytes: baseline + 32,
      })
      assert.notEqual(out, payload)
      const parts = out.messages[0].content
      assert.ok(!parts.some((p) => p.type === 'input_audio'), 'over-budget file not inlined')
      assert.ok(parts[0].text.includes('未内联发送'), 'omission note written')
      assert.ok(MAX_MULTIMODAL_SINGLE_FILE_RAW_BYTES < MAX_MULTIMODAL_REQUEST_JSON_BYTES)
      passed += 1
    }

    // ── anthropic-messages: document + video, never audio ──────────────────
    {
      const notes = [
        attachmentNote(sessionDir, 'doc.pdf', 'uploads/doc.pdf'),
        attachmentNote(sessionDir, 'e.mp4', 'uploads/e.mp4'),
        attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav'),
      ].join('\n')
      const payload = { messages: [userMessage(notes)] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('anthropic-messages'),
      })
      const parts = out.messages[0].content
      const doc = parts.find((p) => p.type === 'document')
      const video = parts.find((p) => p.type === 'video')
      assert.ok(doc, 'pdf encoded as document')
      assert.equal(doc.title, 'doc.pdf')
      assert.equal(doc.source.type, 'base64')
      assert.equal(doc.source.media_type, 'application/pdf')
      assert.equal(doc.source.data, pdfBytes.toString('base64'))
      assert.ok(video, 'video encoded on anthropic')
      assert.equal(video.source.media_type, 'video/mp4')
      assert.ok(!parts.some((p) => p.type === 'input_audio'), 'audio never encoded on anthropic-messages')
      assert.ok(!JSON.stringify(parts).includes(wavBytes.toString('base64')), 'audio bytes absent on anthropic')
      passed += 1
    }

    // ── openai-responses: input_audio + input_file, no video ───────────────
    {
      const notes = [
        attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav'),
        attachmentNote(sessionDir, 'doc.pdf', 'uploads/doc.pdf'),
        attachmentNote(sessionDir, 'e.mp4', 'uploads/e.mp4'),
      ].join('\n')
      const payload = { input: [{ role: 'user', content: notes }] }
      const out = injectMultimodalAttachmentsIntoPayload(payload, {
        sessionCwd: sessionDir,
        model: model('openai-responses'),
      })
      const parts = findParts(out, 'responses')
      const audio = parts.find((p) => p.type === 'input_audio')
      const file = parts.find((p) => p.type === 'input_file')
      assert.ok(audio, 'audio encoded on responses')
      assert.equal(audio.input_audio.format, 'wav')
      assert.ok(file, 'pdf encoded as input_file')
      assert.equal(file.filename, 'doc.pdf')
      assert.equal(file.file_data, `data:application/pdf;base64,${pdfBytes.toString('base64')}`)
      assert.ok(!parts.some((p) => p.type === 'video_url' || p.type === 'video'), 'video not emitted on responses')
      passed += 1
    }

    // ── extension factory wiring and failure safety ────────────────────────
    {
      const note = attachmentNote(sessionDir, 'a.wav', 'uploads/a.wav')
      const payload = { messages: [userMessage(note)] }
      let handler
      const pi = {
        on: (event, fn) => {
          if (event === 'before_provider_request') handler = fn
        },
      }
      createMultimodalAttachmentExtension({
        sessionCwd: () => sessionDir,
        model: () => model('openai-completions'),
      })(pi)
      assert.equal(typeof handler, 'function', 'before_provider_request registered')
      const out = handler(
        { payload },
        { model: model('openai-completions') },
      )
      assert.ok(findParts(out).some((p) => p.type === 'input_audio'), 'hook returns transformed payload')
      const unchanged = handler({ payload }, { model: { id: 'text-model', api: 'openai-completions' } })
      assert.equal(unchanged, payload, 'hook is a no-op for non-multimodal model')
      const throwing = createMultimodalAttachmentExtension({
        sessionCwd: () => {
          throw new Error('boom')
        },
      })
      let throwingHandler
      throwing({ on: (_e, fn) => { throwingHandler = fn } })
      assert.equal(throwingHandler({ payload }, { model: model('openai-completions') }), undefined, 'hook errors return undefined')
      passed += 1
    }

    // ── static wiring in both agent seats ──────────────────────────────────
    {
      const host = readFileSync(join(HERE, 'piSession.ts'), 'utf8')
      const worker = readFileSync(join(HERE, 'sandbox/agentWorker.ts'), 'utf8')
      assert.ok(host.includes('createMultimodalAttachmentExtension('), 'piSession wires the extension')
      assert.ok(worker.includes('createMultimodalAttachmentExtension('), 'agentWorker wires the extension')
      assert.ok(host.includes("from './multimodalAttachments'"), 'piSession imports the shared module')
      assert.ok(worker.includes("from '../multimodalAttachments'"), 'agentWorker imports the shared module')
      passed += 1
    }

    console.log(`${passed} passed, 0 failed`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

main()
