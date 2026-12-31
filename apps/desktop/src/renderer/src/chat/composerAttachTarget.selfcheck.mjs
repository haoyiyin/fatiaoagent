#!/usr/bin/env node
/**
 * A queued paste/drop must stay bound to the draft it was made in.
 * Run: node apps/desktop/src/renderer/src/chat/composerAttachTarget.selfcheck.mjs
 *
 * `ChatPanel` keys `ChatComposer` by session id, so a drop queued behind a slow
 * ingest (or the open picker dialog) can start AFTER the user switched from A to
 * B. A's composer is then unmounted: `chipInputRef.current` is null, B's chips are
 * the only ones mounted, and the old body still read
 * `chipInputRef.current?.getAttachments() ?? attachmentsRef.current`. Consequences:
 *  - the prune ran `pruneStagedUploads({ sessionId: A, keep: B's relPaths })`, which
 *    deletes every staged copy A's draft still references (main keeps only the
 *    listed names) — the user's A draft chips pointed at deleted files;
 *  - the ATTACHMENT_MAX cap and the pasted-<HHMMSS> dedupe counted/compared
 *    against B's draft, so A's paste got B's name suffix or was "full".
 *
 * `resolveAttachTarget` is the single decision point; this gate pins all four
 * inputs (live chips of the mounted composer, the original stash, the persisted
 * mirror, and the raw session ids) plus the cap/naming/prune consequences.
 */
import assert from 'node:assert/strict'
import { resolveAttachTarget } from './composerAttachTarget.ts'
import { collectDroppedFiles, DROP_FILE_MAX } from './composerDrop.ts'
import { pastedFileList } from './composerPasteFiles.ts'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}

const T = Date.UTC(2026, 9, 30, 4, 5, 6)
const chip = (id, name) => ({ id, name, relPath: `uploads/${name}`, size: 1 })

const A_CHIP = chip('a1', 'pasted-040506.png')
const A_STORED = [chip('a0', 'notes.txt'), A_CHIP]
const B_CHIPS = [
  chip('b1', 'pasted-040506.png'),
  chip('b2', 'pasted-040506-2.png'),
  chip('b3', 'pasted-040506-3.png'),
]
const ids = (atts) => atts.map((a) => a.id)

check('A gesture whose composer still owns A measures against A live chips', () => {
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'A',
    liveAttachments: [A_CHIP],
    stashedAttachments: A_STORED,
    storedAttachments: A_STORED,
  })
  assert.deepEqual(ids(t.attachments), ['a1'], 'live chips of the same session are authoritative')
  assert.equal(t.ownsComposer, true)
})

check('A gesture that runs after switching to B never sees B chips', () => {
  // The ref that used to be read: B's mounted chips, with B's live session id.
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'B',
    liveAttachments: B_CHIPS,
    stashedAttachments: A_STORED,
    storedAttachments: A_STORED,
  })
  assert.deepEqual(ids(t.attachments), ['a0', 'a1'], 'the ORIGINAL draft wins over the mounted one')
  assert.equal(t.ownsComposer, false, 'the mounted composer is not A\'s, so chips must go to the stash')
  assert.ok(!ids(t.attachments).some((id) => id.startsWith('b')), 'no B chip may leak into A\'s decision')
})

check('A gesture running after A unmounted (stale active-id ref) reads A\'s stash', () => {
  // `activeSessionIdRef.current` freezes on A once the component is gone: the raw id
  // comparison still says "A is active", so only `liveAttachments === undefined`
  // can tell the gesture its composer no longer exists.
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'A',
    liveAttachments: undefined,
    stashedAttachments: A_STORED,
    storedAttachments: A_STORED,
  })
  assert.deepEqual(ids(t.attachments), ['a0', 'a1'])
  assert.equal(t.ownsComposer, false)
})

check('an empty mounted composer is live ([]) and never falls back to another draft', () => {
  const t = resolveAttachTarget({ sessionId: 'A', activeSessionId: 'A', liveAttachments: [] })
  assert.deepEqual(t.attachments, [])
  assert.equal(t.ownsComposer, true, '[] is a mounted empty composer, not an unmounted one')
})

check('no stash yet falls back to the persisted draft of the SAME session', () => {
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'B',
    liveAttachments: B_CHIPS,
    stashedAttachments: undefined,
    storedAttachments: A_STORED,
  })
  assert.deepEqual(ids(t.attachments), ['a0', 'a1'])
})

check('nothing stored means an empty draft, not the mounted session\'s chips', () => {
  const t = resolveAttachTarget({ sessionId: 'A', activeSessionId: 'B', liveAttachments: B_CHIPS })
  assert.deepEqual(t.attachments, [])
  assert.equal(t.ownsComposer, false)
})

check('the prune keeps A\'s relPaths, never B\'s', () => {
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'B',
    liveAttachments: B_CHIPS,
    stashedAttachments: A_STORED,
  })
  const keep = t.attachments.map((a) => a.relPath)
  assert.deepEqual(keep, ['uploads/notes.txt', 'uploads/pasted-040506.png'])
  assert.ok(!keep.includes('uploads/pasted-040506-2.png'), 'B\'s relPaths must not survive as the keep list')
})

check('the ATTACHMENT_MAX cap counts A\'s chips, so A\'s paste is still accepted', () => {
  const full = Array.from({ length: DROP_FILE_MAX }, (_, i) => chip(`b${i}`, `b${i}.png`))
  const queued = resolveAttachTarget({ sessionId: 'A', activeSessionId: 'B', liveAttachments: full, stashedAttachments: [A_CHIP] })
  const remaining = Math.max(0, DROP_FILE_MAX - queued.attachments.length)
  const dropped = collectDroppedFiles({ files: [{ name: 'shot.png', size: 4 }] }, remaining)
  assert.equal(dropped.accepted.length, 1, 'a full OTHER draft must not reject A\'s paste')
  assert.equal(dropped.rejectedCount, 0)

  // Negative control: measuring against B (what the old body did) rejects it.
  const bRemaining = Math.max(0, DROP_FILE_MAX - full.length)
  assert.equal(collectDroppedFiles({ files: [{ name: 'shot.png', size: 4 }] }, bRemaining).accepted.length, 0)
})

check('the pasted-<HHMMSS> dedupe uses A\'s names, not B\'s', () => {
  const t = resolveAttachTarget({
    sessionId: 'A',
    activeSessionId: 'B',
    liveAttachments: B_CHIPS,
    stashedAttachments: [A_CHIP],
  })
  const anon = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' })
  const named = pastedFileList([anon], T, t.attachments.map((a) => a.name))
  assert.equal(named[0].name, 'pasted-040506-2.png', 'deduped against A\'s chip (one suffix), not B\'s three')
})

if (failed) {
  console.error(`\ncomposerAttachTarget.selfcheck: ${failed}/${checks} FAILED`)
  process.exit(1)
}
console.log(`\ncomposerAttachTarget.selfcheck: all ${checks} passed`)
