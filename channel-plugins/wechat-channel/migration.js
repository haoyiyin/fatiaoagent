// migration.js — read-only, idempotent v1 migration from the retired bundled
// `<dataRoot>/bots/channels/wechat/` store into this standalone pack's own
// data dir `<dataRoot>/agent/plugins/wechat-channel/data/`.
//
// Rollback safety: the legacy directory is ONLY read. It is never renamed,
// rewritten or removed, and the host's `<dataRoot>/bots/channels/bindings.json`
// is read-only as well. A marker (`migrated-v1.json`) inside the pack data dir
// makes the migration run once per data root; a second call is a no-op so a
// later user edit in the pack dir can never be clobbered by stale legacy files.
//
// The WeChat channel store has TWO layers (store.js), and the migration carries
// both: the channel-level files below plus the whole `accounts/` tree (each
// account's config.json / state.json / account.json / sync.json / delivered.json
// / sessions/). Copying is skip-if-present per file, so a partially migrated
// pack dir never loses the files it already owns.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  lstatSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { bindAccount, isSafeAccountId, isSafeBotId, readBindings } from './lib/bindings.js'

const MARKER = 'migrated-v1.json'
const LEGACY_FILES = [
  // `accounts.json` is the pre-multi-account account list some builds wrote before
  // `bots.json` became the single source of truth.
  'accounts.json',
  'bots.json',
  'config.json',
  'session-ids.json',
  'rooms.json',
  'outbox.json',
]
const LEGACY_DIRS = ['accounts']

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

function copyFileAtomic(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  const tmp = `${dst}.${process.pid}.tmp`
  writeFileSync(tmp, readFileSync(src))
  renameSync(tmp, dst)
}

/** Copies a directory tree, skipping anything whose destination already exists. */
function copyDirSkipExisting(srcDir, dstDir) {
  let count = 0
  if (!existsSync(srcDir)) return count
  let entries = []
  try {
    entries = readdirSync(srcDir, { withFileTypes: true })
  } catch {
    return count
  }
  mkdirSync(dstDir, { recursive: true })
  for (const ent of entries) {
    const src = join(srcDir, ent.name)
    const dst = join(dstDir, ent.name)
    let st
    try {
      st = lstatSync(src)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue // never follow a link out of the legacy dir
    if (st.isDirectory()) {
      count += copyDirSkipExisting(src, dst)
      continue
    }
    if (!st.isFile()) continue
    if (existsSync(dst)) continue
    try {
      copyFileAtomic(src, dst)
      count++
    } catch {
      /* fail-soft: one unreadable file must not break the rest of the migration */
    }
  }
  return count
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The old combined store kept every channel's session contexts in one
 * `<dataRoot>/bots/channels/sessions.json`. Partition this channel's rows into
 * `<packDataDir>/sessions.json` without clobbering contexts already owned by
 * the pack.
 */
function importSharedSessionContexts(root, pack, channel) {
  const legacy = readJsonSafe(join(root, 'bots', 'channels', 'sessions.json'))
  const legacySessions = legacy && typeof legacy.sessions === 'object' && !Array.isArray(legacy.sessions) ? legacy.sessions : {}
  const currentFile = join(pack, 'sessions.json')
  const current = readJsonSafe(currentFile)
  const existing = current && typeof current.sessions === 'object' && !Array.isArray(current.sessions) ? current.sessions : {}
  const next = { ...existing }
  let importedContexts = 0
  for (const [sid, rec] of Object.entries(legacySessions)) {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(sid)) continue
    if (!rec || typeof rec !== 'object' || rec.channel !== channel) continue
    if (Object.prototype.hasOwnProperty.call(existing, sid)) continue
    next[sid] = rec
    importedContexts++
  }
  if (importedContexts > 0) {
    writeAtomic(currentFile, JSON.stringify({ version: 1, sessions: next }, null, 2))
  }
  return importedContexts
}

/**
 * Runs the v1 legacy migration once (guarded by `<packDataDir>/migrated-v1.json`).
 * Returns a summary; never throws for malformed legacy files.
 */
export function migrateLegacyWechatData({ dataRoot, packDataDir } = {}) {
  const root = String(dataRoot || '')
  const pack = String(packDataDir || '')
  if (!root || !pack) return { skipped: true, reason: 'missing-paths', copied: [], importedBindings: 0 }

  const markerFile = join(pack, MARKER)
  if (existsSync(markerFile)) {
    return { skipped: true, reason: 'already-migrated', copied: [], importedBindings: 0 }
  }

  mkdirSync(pack, { recursive: true })
  const legacyDir = join(root, 'bots', 'channels', 'wechat')
  const legacyPresent = existsSync(legacyDir)
  const copied = []

  if (legacyPresent) {
    for (const name of LEGACY_FILES) {
      const src = join(legacyDir, name)
      const dst = join(pack, name)
      if (!existsSync(src) || existsSync(dst)) continue
      try {
        if (!lstatSync(src).isFile()) continue
        copyFileAtomic(src, dst)
        copied.push(name)
      } catch {
        /* skip unreadable legacy file */
      }
    }
    for (const name of LEGACY_DIRS) {
      const src = join(legacyDir, name)
      const dst = join(pack, name)
      if (!existsSync(src)) continue
      try {
        if (!lstatSync(src).isDirectory()) continue
        copyDirSkipExisting(src, dst)
        copied.push(`${name}/`)
      } catch {
        /* skip unreadable legacy dir */
      }
    }
  }

  const importedContexts = importSharedSessionContexts(root, pack, 'wechat')

  // Import host bindings whose channel is This one into the pack-local bindings
  // file. `<dataRoot>/bots/channels/bindings.json` stays untouched.
  let importedBindings = 0
  const legacyBindings = readJsonSafe(join(root, 'bots', 'channels', 'bindings.json'))
  const legacyRows = Array.isArray(legacyBindings?.bindings) ? legacyBindings.bindings : []
  if (legacyRows.length > 0) {
    const existing = readBindings(pack)
    const existingAccounts = new Set(existing.map((b) => b.accountId))
    for (const row of legacyRows) {
      if (!row || typeof row !== 'object' || row.channel !== 'wechat') continue
      const accountId = typeof row.accountId === 'string' ? row.accountId : ''
      const botId = typeof row.botId === 'string' ? row.botId : ''
      if (!isSafeAccountId(accountId) || !isSafeBotId(botId)) continue
      if (existingAccounts.has(accountId)) continue // keep the pack's own binding
      try {
        bindAccount(pack, { accountId, botId })
        existingAccounts.add(accountId)
        importedBindings++
      } catch {
        /* invalid row skipped */
      }
    }
  }

  try {
    writeAtomic(
      markerFile,
      JSON.stringify(
        {
          version: 1,
          migratedAt: Date.now(),
          legacyPresent,
          copied,
          importedBindings,
          importedContexts,
        },
        null,
        2,
      ),
    )
  } catch {
    /* a marker write failure is not fatal for the copied files */
  }

  return { skipped: false, legacyPresent, copied, importedBindings }
}

export { MARKER }
