#!/usr/bin/env node
/**
 * Drop → attach: collect what the user dropped, and keep it across the wait.
 * Run: node apps/desktop/src/renderer/src/chat/ChatComposer.drop.selfcheck.mjs
 *
 * Two gates:
 *  1. the cap/oversize collector (`collectDroppedFiles`);
 *  2. the STALE FileList. A browser only lets a listener read
 *     `event.dataTransfer.files` while the event is being dispatched — Chromium
 *     empties the drag data store when the listener returns. `handleDrop` used to
 *     hand the live `dataTransfer.files` to the queued `attachFiles` body, which
 *     runs after the slot frees (a slow ingest, or the native picker dialog held
 *     open for minutes). By then the FileList is empty: no chip, no staged bytes,
 *     and because the count was 0 not even the cap warning — a silent lost drop.
 *     `snapshotDropFiles` copies the list synchronously, during dispatch.
 */
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { collectDroppedFiles, snapshotDropFiles, DROP_FILE_MAX, DROP_FILE_BYTES_MAX } from './composerDrop.ts'
import { withAttachLock, serializeAttachGesture } from './attachSingleFlight.ts'

const tick = () => new Promise((r) => setTimeout(r, 0))

const png = { name: 'image.png', size: 12, arrayBuffer: async () => new ArrayBuffer(12) }
const pdf = { name: 'paper.pdf', size: 24, arrayBuffer: async () => new ArrayBuffer(24) }
const zip = { name: 'huge.zip', size: DROP_FILE_BYTES_MAX + 1, arrayBuffer: async () => new ArrayBuffer(0) }
let result = collectDroppedFiles({ files: [png, pdf, zip] })
assert.deepEqual(result.accepted, [png, pdf])
assert.deepEqual(result.rejectedOversize, [zip])
assert.equal(result.rejectedCount, 0)
console.log('PASS: png/pdf accepted and oversized zip rejected')

const twelve = Array.from({ length: 12 }, (_, i) => ({ ...png, name: `f${i}.png` }))
result = collectDroppedFiles({ files: twelve })
assert.equal(result.accepted.length, DROP_FILE_MAX)
assert.equal(result.rejectedCount, 2)
console.log('PASS: drop capped at ATTACHMENT_MAX')

result = collectDroppedFiles({ files: [] })
assert.deepEqual(result, { accepted: [], rejectedOversize: [], rejectedCount: 0 })
console.log('PASS: empty drop is no-op')

// ── a drop's DataTransfer dies with the event ─────────────────────────────────
/** Models Chromium's drop event: `files` is readable only until the listener returns. */
function liveDataTransfer(files) {
  let live = true
  return {
    get files() {
      return live ? files : []
    },
    /** The browser's post-dispatch cleanup. */
    endDispatch() {
      live = false
    },
  }
}

{
  const dt = liveDataTransfer([png, pdf])
  const snap = snapshotDropFiles(dt) // synchronous, inside the handler
  dt.endDispatch()
  await tick() // the queued gesture body runs in a later task
  assert.deepEqual(snap, [png, pdf], 'the snapshot keeps the files the event was carrying')
  assert.deepEqual(
    collectDroppedFiles({ files: dt.files }).accepted,
    [],
    'negative control: reading the live FileList after dispatch yields nothing (the old wiring)',
  )
  console.log('PASS: a drop FileList read after dispatch is empty; the synchronous snapshot is not')
}

{
  // Same failure, through the real queue: a picker/ingest already holds the slot,
  // which is exactly when the gesture body is deferred past the event.
  let release
  const holder = withAttachLock('sess-filetlist', () => new Promise((r) => { release = r }))
  const dt = liveDataTransfer([png, pdf])
  const snap = snapshotDropFiles(dt)
  let lateLiveRead = null
  let lateSnapshotRead = null
  const gesture = serializeAttachGesture('sess-filetlist', async () => {
    lateLiveRead = collectDroppedFiles({ files: dt.files }) // what the old body read
    lateSnapshotRead = collectDroppedFiles({ files: snap }) // what it must read
  })
  dt.endDispatch()
  await tick()
  release()
  await Promise.all([holder, gesture])
  assert.equal(lateLiveRead.accepted.length, 0, 'the queued live read lost the dropped file pair')
  assert.deepEqual(lateSnapshotRead.accepted, [png, pdf], 'the snapshot survives being queued behind the slot')
  console.log('PASS: a drop queued behind the attach slot still carries its files (snapshot before await)')
}

// ── wiring ───────────────────────────────────────────────────────────────────
const source = readFileSync(new URL('./ChatComposer.tsx', import.meta.url), 'utf8')
assert.match(source, /onDragOver=\{\(e\) => \{ e\.preventDefault\(\)/)
assert.match(source, /sessionIngestFiles\(\{ sessionId: sid, files \}\)/)
assert.match(source, /composer\.needTask/)
assert.match(source, /outline: '2px dashed currentColor'/)
console.log('PASS: composer drop wiring, no-session warning, and affordance')

const dropAt = source.indexOf('const handleDrop = useCallback')
assert.notEqual(dropAt, -1, 'handleDrop exists')
const dropBody = source.slice(dropAt, source.indexOf('\n  }, [attachFiles])', dropAt) + 20)
const snapAt = dropBody.indexOf('snapshotDropFiles(e.dataTransfer)')
const awaitAt = dropBody.indexOf('await attachFiles(')
assert.notEqual(snapAt, -1, 'handleDrop snapshots the FileList instead of handing it to the queue')
assert.ok(snapAt < awaitAt, 'the snapshot happens BEFORE the gesture is queued')
assert.ok(
  !/attachFiles\(e\.dataTransfer\.files\)/.test(source),
  'a live DataTransfer FileList must never be handed to the queued body',
)

// ...and so does every other entry into the queue (the paste path passes File[]).
const attachAt = source.indexOf('const attachFiles = useCallback')
const attachBody = source.slice(attachAt, source.indexOf('\n  }, [store.activeSessionId', attachAt))
const payloadAt = attachBody.indexOf('const payload = Array.from(incoming)')
const queueAt = attachBody.indexOf('serializeAttachGesture(sid')
assert.notEqual(payloadAt, -1, 'attachFiles snapshots its payload')
assert.ok(payloadAt < queueAt, 'the payload snapshot happens before the queue')
console.log('PASS: ChatComposer snapshots drop payloads synchronously, before any await')

console.log('ChatComposer.drop.selfcheck: all passed')
