#!/usr/bin/env node
/**
 * session/ingest selfcheck — run:
 *   node apps/desktop/src/main/session/ingest.selfcheck.mjs
 *
 * Exercises the REAL ingestSessionFiles + MAX_UPLOAD_BYTES from session/ingest.ts
 * via Node typeless ESM. ingest.ts is node-pure (only path/fs + artifact/tools +
 * session/store), so no electron stub is required; the test wires the in-memory
 * dataRoot (setSessionsDataRoot / setArtifactDataRoot + FATIAO_DATA_ROOT) the
 * same way the real IPC bootstrap does.
 */
import { existsSync as fsExists, mkdirSync, mkdtempSync, readFileSync as readFileBytes, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href

installTsHooks()

const { ingestSessionFiles, MAX_UPLOAD_BYTES, MAX_UPLOAD_NAME_CHARS, resolveUploadName, isReservedUploadName, ingestExistingSessionFiles, suffixedUploadName } = await import('./ingest.ts')
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot, listArtifactMeta } = await import('../artifact/store.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-ingest-'))
try {
  // Mirror the IPC bootstrap wiring so ingest.ts finds its dataRoot.
  process.env.FATIAO_DATA_ROOT = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)

  // ── MAX_UPLOAD_BYTES constant ──
  check('MAX_UPLOAD_BYTES === 50MiB', MAX_UPLOAD_BYTES === 50 * 1024 * 1024)

  // ── ingest a .md → selection phase stages without artifactId, send-time gets it ──
  const staging = await ingestSessionFiles('selfcheck-sess-md', [
    { name: 'notes.md', bytes: new TextEncoder().encode('# hello\n\nbody\n') },
  ])
  check('staging ok:true', staging.ok === true)
  if (staging.ok) {
    const v = staging.value
    check('staging returns one value', Array.isArray(v) && v.length === 1)
    check('staging does NOT carry artifactId', !v[0]?.artifactId)
    check('staging relPath under uploads/', Array.isArray(v) && v[0]?.relPath.startsWith('uploads/'))
  }
  // Send-time path: ensure session dir + ingestExistingSessionFiles stamps artifactId.
  if (staging.ok) {
    const { ensureSessionDir } = await import('./store.ts')
    const sessDir = ensureSessionDir('selfcheck-sess-md')
    const sendTime = await ingestExistingSessionFiles('selfcheck-sess-md', staging.value)
    check('send-time ok:true', Array.isArray(sendTime.rows))
    if (Array.isArray(sendTime.rows)) {
      check('send-time returns one value', sendTime.rows.length === 1)
      check('send-time DOES carry artifactId', sendTime.rows.every((r) => typeof r.artifactId === 'string' && r.artifactId.length > 0))
    }
  }

  // ── ingest a Windows reserved name → ok:false with Chinese message ──
  // NOTE: product code now enforces WINDOWS_RESERVED_NAME on ALL platforms,
  // not just win32. The name travels across machines, so accepting CON.txt
  // on macOS creates files unreadable on Windows.
  {
    const reserved = await ingestSessionFiles('selfcheck-sess-md', [
      { name: 'CON.txt', bytes: new TextEncoder().encode('x') },
    ])
    check('reserved name ingest ok:false (cross-platform)', reserved.ok === false)
    check(
      'reserved name ingest error message',
      reserved.ok === false && typeof reserved.message === 'string' && reserved.message.length > 0,
    )
  }

  // ── Windows reserved stems: the prefix before the FIRST dot decides ──
  // Measured on win11 before the fix: the guard took the stem with `lastIndexOf('.')`,
  // so `nul.tar.gz` (`nul.tar`) and `con.backup.txt` (`con.backup`) missed the device
  // table and were WRITTEN into uploads/. Win32 matches the device name against the
  // text before the first dot, so every one of these must be refused on ALL platforms.
  {
    const reserved = [
      'CON.txt',
      'nul.tar.gz',
      'con.backup.txt',
      'LPT1.a.b',
      'aux.v1.0.docx',
      'COM9.tar.gz',
      'prn',
      'nul',
    ]
    for (const name of reserved) {
      check(`reserved name is refused: ${name}`, resolveUploadName(name).kind === 'refuse')
      check(`isReservedUploadName(${name})`, isReservedUploadName(name) === true)
    }
    const verdict = resolveUploadName('nul.tar.gz')
    check(
      'reserved refusal carries E_UPLOAD_RESERVED_NAME',
      verdict.kind === 'refuse' && verdict.envelope.fatiaoCode === 'E_UPLOAD_RESERVED_NAME',
      verdict.kind === 'refuse' ? String(verdict.envelope.fatiaoCode) : verdict.kind,
    )
    // The same rule must NOT over-reach: a leading dot means the whole name is the stem
    // (`.nul` ≠ `nul`), and only the text before the first dot is compared, so these are
    // ordinary filenames on all platforms too.
    const allowed = ['.nul', '.aux', 'console.txt', 'null.md', 'my.nul', 'auxiliary-notes.md', 'lpt1x.txt', 'com0.txt']
    for (const name of allowed) {
      check(`not a reserved stem: ${name}`, isReservedUploadName(name) === false)
      check(`accepts ${name}`, resolveUploadName(name).kind === 'ok')
    }
  }

  // ── a renderer-supplied name must never escape the session's uploads/ dir ──
  // Measured before the fix: '../../evil.docx' landed at <dataRoot>/sessions/evil.docx.
  {
    const { existsSync: ex, readdirSync: rd } = await import('node:fs')
    const trav = await ingestSessionFiles('selfcheck-sess-md', [
      { name: '../../evil.docx', bytes: new TextEncoder().encode('x') },
    ])
    const nm = trav.ok === true ? trav.value[0]?.name : ''
    check('traversal name reduced to a bare file name', nm === 'evil.docx')
    check('traversal name does not escape uploads/', !String(nm).includes('..') && !String(nm).includes('/'))
    const escaped = ex(join(dataRoot, 'sessions', 'evil.docx'))
    check('traversal name wrote nothing outside uploads/', escaped === false)
    // ensureSessionDir already ran above, so reuse ITS absolute dir rather than assuming the layout.
    const { ensureSessionDir } = await import('./store.ts')
    const uploads = join(ensureSessionDir('selfcheck-sess-md').absolutePath, 'uploads')
    const names = ex(uploads) ? rd(uploads) : []
    check('traversal upload landed inside uploads/', names.includes('evil.docx'))
  }

  // ── the size cap is enforced, not just declared ──
  {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1)
    const r = await ingestSessionFiles('selfcheck-sess-md', [{ name: 'toobig.docx', bytes: big }])
    check('oversize upload is refused', r.ok === false)
    check(
      'oversize refusal carries a user-facing reason',
      r.ok === false && typeof r.message === 'string' && r.message.length > 0,
      r.ok === false ? String(r.message).slice(0, 60) : '',
    )
  }

  // ── a failure mid-batch must not leave earlier files orphaned (all-or-nothing) ──
  // Measured before the fix: batch [ok, oversize] returned ok:false but "first.txt" stayed in
  // uploads/ with no card, so the retry uploaded it again as "first_1.txt".
  {
    const { existsSync: ex2, readdirSync: rd2 } = await import('node:fs')
    const { ensureSessionDir: esd } = await import('./store.ts')
    const sess = 'selfcheck-sess-batch'
    const uploads = join(esd(sess).absolutePath, 'uploads')
    const before = ex2(uploads) ? rd2(uploads) : []
    check('batch fixture starts empty', before.length === 0, JSON.stringify(before))
    const batch = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: new TextEncoder().encode('keep me?') },
      { name: 'second.txt', bytes: new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    ])
    check('batch with an oversize member is refused', batch.ok === false)
    const after = ex2(uploads) ? rd2(uploads) : []
    check('batch failure leaves NO orphan file from this batch', after.length === 0, JSON.stringify(after))
    // A rolled-back batch must also undo its CARDS. Commit a2a0b005 removed the files but the
    // artifacts index kept a row (+ the document JSON on disk) pointing at an `uploads/first.txt`
    // that no longer exists — a ghost card, worse than the orphan file it set out to remove.
    const { listArtifactMeta } = await import('../artifact/store.ts')
    const { readFileSync: rf } = await import('node:fs')
    const ghostMeta = listArtifactMeta({ sessionId: sess })
    check('batch rollback leaves NO artifact row for the session', ghostMeta.length === 0, JSON.stringify(ghostMeta.map((m) => m.id)))
    const artDir = join(dataRoot, 'artifacts')
    const ghostDocs = (ex2(artDir) ? rd2(artDir) : []).filter(
      (n) => n.startsWith('art_') && n.endsWith('.json') && rf(join(artDir, n), 'utf8').includes('uploads/first.txt'),
    )
    check('batch rollback leaves NO artifact JSON for uploads/first.txt', ghostDocs.length === 0, JSON.stringify(ghostDocs))
    // and a retry after shrinking the second file must not produce first_1.txt
    const retry = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: new TextEncoder().encode('keep me?') },
      { name: 'second.txt', bytes: new TextEncoder().encode('small now') },
    ])
    check('retry staging ok:true', retry.ok === true)
    if (retry.ok) {
      const rv = retry.value
      check('retry staging has no _1', !rv[0]?.name.includes('_1'))
      check('retry staging does NOT carry artifactId', !rv[0]?.artifactId)
      // Send-time: ensureSessionDir + ingestExistingSessionFiles stamps artifactId.
      const { ensureSessionDir } = await import('./store.ts')
      const sessDir = ensureSessionDir(sess)
      const sendTime = await ingestExistingSessionFiles(sess, rv)
      check('retry send-time ok:true', Array.isArray(sendTime.rows))
      if (Array.isArray(sendTime.rows)) {
        check('retry send-time returns two values', sendTime.rows.length === 2)
        check('retry send-time DOES carry artifactId', sendTime.rows.every((r) => typeof r.artifactId === 'string' && r.artifactId.length > 0))
      }
    }
    // one card per file, and a NEW id: reusing the rolled-back one would mean `forgetImportIndex`
    // did not run (the retry would then point at a deleted card).
    const retryMeta = listArtifactMeta({ sessionId: sess })
    const firstDocs = retryMeta.filter((m) => m.title === 'first.txt')
    check('retry yields exactly ONE card for first.txt', firstDocs.length === 1, JSON.stringify(retryMeta.map((m) => m.title)))
  }

  // ── same-name different-bytes uploads never overwrite each other ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const A = enc.encode('image-A')
    const B = enc.encode('image-B')
    const sess = 'selfcheck-sess-same-name'
    const uploads = join(ensureSessionDir(sess).absolutePath, 'uploads')

    const r1 = await ingestSessionFiles(sess, [{ name: 'image.png', bytes: A }])
    const r2 = await ingestSessionFiles(sess, [{ name: 'image.png', bytes: B }])
    check('separate same-name ingest 1 ok', r1.ok === true && r1.value[0]?.name === 'image.png')
    check('separate same-name ingest 2 ok', r2.ok === true && r2.value[0]?.name === 'image_1.png')
    check(
      'both same-name files exist with original bytes',
      fsExists(join(uploads, 'image.png')) &&
        fsExists(join(uploads, 'image_1.png')) &&
        readFileBytes(join(uploads, 'image.png')).equals(Buffer.from(A)) &&
        readFileBytes(join(uploads, 'image_1.png')).equals(Buffer.from(B)),
    )
    ensureSessionDir(sess)
    const sendTime = await ingestExistingSessionFiles(sess, [
      ...(r1.ok ? r1.value : []),
      ...(r2.ok ? r2.value : []),
    ])
    check(
      'same-name rows get distinct artifactIds',
      sendTime.rows.length === 2 &&
        typeof sendTime.rows[0]?.artifactId === 'string' &&
        typeof sendTime.rows[1]?.artifactId === 'string' &&
        sendTime.rows[0].artifactId !== sendTime.rows[1].artifactId,
    )
  }

  // ── single batch: two same-name different-bytes files both survive ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const A = enc.encode('shot-A')
    const B = enc.encode('shot-B')
    const sess = 'selfcheck-sess-batch-same-name'
    const uploads = join(ensureSessionDir(sess).absolutePath, 'uploads')
    const r = await ingestSessionFiles(sess, [
      { name: 'shot.png', bytes: A },
      { name: 'shot.png', bytes: B },
    ])
    check(
      'single batch same-name returns 2 entries shot.png + shot_1.png',
      r.ok === true && r.value.length === 2 && r.value[0]?.name === 'shot.png' && r.value[1]?.name === 'shot_1.png',
    )
    check(
      'single batch same-name files intact with distinct bytes',
      fsExists(join(uploads, 'shot.png')) &&
        fsExists(join(uploads, 'shot_1.png')) &&
        readFileBytes(join(uploads, 'shot.png')).equals(Buffer.from(A)) &&
        readFileBytes(join(uploads, 'shot_1.png')).equals(Buffer.from(B)),
    )
  }

  // ── identical bytes duplicate still skipped with warning (FA6-1) ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const sameBytes = enc.encode('duplicate-bytes')
    const sess = 'selfcheck-sess-dup-bytes'
    ensureSessionDir(sess)
    const first = await ingestSessionFiles(sess, [{ name: 'dup.png', bytes: sameBytes }])
    check('duplicate fixture first ingest ok', first.ok === true && first.value.length === 1)
    const second = await ingestSessionFiles(sess, [{ name: 'dup.png', bytes: sameBytes }])
    check(
      'identical bytes duplicate is skipped with E_UPLOAD_WARN_DUPLICATE',
      second.ok === true &&
        second.value.length === 0 &&
        Array.isArray(second.warnings) &&
        second.warnings.some((w) => typeof w === 'object' && w?.fatiaoCode === 'E_UPLOAD_WARN_DUPLICATE'),
    )
  }

  // ── cross-turn preservation: new turn never overwrites earlier upload ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const A = enc.encode('turn1-bytes')
    const B = enc.encode('turn2-bytes')
    const sess = 'selfcheck-sess-cross-turn'
    const uploads = join(ensureSessionDir(sess).absolutePath, 'uploads')
    mkdirSync(uploads, { recursive: true })
    writeFileSync(join(uploads, 'turn.png'), A)
    const r = await ingestSessionFiles(sess, [{ name: 'turn.png', bytes: B }])
    check(
      'turn 2 same-name lands as turn_1.png and preserves turn.png bytes',
      r.ok === true &&
        r.value[0]?.name === 'turn_1.png' &&
        readFileBytes(join(uploads, 'turn.png')).equals(Buffer.from(A)) &&
        readFileBytes(join(uploads, 'turn_1.png')).equals(Buffer.from(B)),
    )
  }

  // ── batch rollback safety: pre-existing same-name file is untouched ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const A = enc.encode('keep-A')
    const B = enc.encode('keep-B')
    const sess = 'selfcheck-sess-rollback-same-name'
    const uploads = join(ensureSessionDir(sess).absolutePath, 'uploads')
    mkdirSync(uploads, { recursive: true })
    writeFileSync(join(uploads, 'keep.png'), A)
    const r = await ingestSessionFiles(sess, [
      { name: 'keep.png', bytes: B },
      { name: 'oversize.bin', bytes: new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    ])
    check('failing same-name batch returns ok:false', r.ok === false)
    check('rollback removes newly written keep_1.png', !fsExists(join(uploads, 'keep_1.png')))
    check(
      'rollback leaves pre-existing keep.png intact',
      fsExists(join(uploads, 'keep.png')) && readFileBytes(join(uploads, 'keep.png')).equals(Buffer.from(A)),
    )
  }

  // ── long-name suffix respects MAX_UPLOAD_NAME_CHARS ──
  {
    const { ensureSessionDir } = await import('./store.ts')
    const enc = new TextEncoder()
    const longName = `${'a'.repeat(MAX_UPLOAD_NAME_CHARS - 4)}.txt`
    const sess = 'selfcheck-sess-long-suffix'
    ensureSessionDir(sess)
    const r1 = await ingestSessionFiles(sess, [{ name: longName, bytes: enc.encode('long-A') }])
    const r2 = await ingestSessionFiles(sess, [{ name: longName, bytes: enc.encode('long-B') }])
    check('long-name first ingest succeeds', r1.ok === true && r1.value[0]?.name === longName)
    check(
      'long-name second ingest succeeds with length <= MAX_UPLOAD_NAME_CHARS',
      r2.ok === true && typeof r2.value[0]?.name === 'string' && r2.value[0].name.length <= MAX_UPLOAD_NAME_CHARS,
    )
  }

  // ── suffix keeps `_n` intact when ext fills the name budget ──
  // With ext close to MAX_UPLOAD_NAME_CHARS, slicing the tail of `_n${ext}` dropped
  // the `_n` digits (`_11` collided with `_1`), risking an infinite collision loop.
  {
    const stem = 'a'
    const ext = '.' + 'b'.repeat(MAX_UPLOAD_NAME_CHARS - 2)
    const names = Array.from({ length: 15 }, (_, i) => suffixedUploadName(stem, ext, i + 1))
    check('long-ext suffixed names are 15 distinct', new Set(names).size === 15, JSON.stringify(names.map((n) => n.slice(0, 8))))
    check(
      'long-ext suffixed names stay within budget',
      names.every((n) => n.length <= MAX_UPLOAD_NAME_CHARS),
      JSON.stringify(names.map((n) => n.length)),
    )
    check(
      'long-ext suffixed names never end with dot or space',
      names.every((n) => !/[. ]$/.test(n)),
      JSON.stringify(names.map((n) => n.slice(-3))),
    )
  }

  // sanity: uploads/ dir was created
  const { existsSync } = await import('node:fs')
  check('uploads/ dir created under dataRoot', existsSync(join(dataRoot, 'sessions')))
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
