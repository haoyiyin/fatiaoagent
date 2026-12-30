// migration.js — read-only, idempotent v1 migration from the retired bundled
// `<dataRoot>/bots/channels/telegram/` store into this standalone pack's own
// data dir `<dataRoot>/agent/plugins/telegram-channel/data/`.
//
// Rollback safety: the legacy directory is ONLY read. It is never renamed,
// rewritten or removed, and the host's `<dataRoot>/bots/channels/bindings.json`
// is read-only as well. A marker (`migrated-v1.json`) inside the pack data dir
// makes the migration run once per data root; a second call is a no-op so a
// later user edit in the pack dir can never be clobbered by stale legacy files.
//
// Users who already ran an older v1 migration keep their `migrated-v1.json`
// marker. They get ONE additive repair pass (guarded by a separate repair
// marker) that copies/imports only data still missing from the pack dir. It
// never touches `bots.json`, never replays legacy bindings, and skips accounts
// that were deleted or disabled in the current pack store.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { bindAccount, isSafeAccountId, isSafeBotId, readBindings } from './lib/bindings.js'

const MARKER = 'migrated-v1.json'
const REPAIR_MARKER = 'migrated-v1-repair.json'
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
// Channel store files, sticky session maps and poller offset/state files.
const LEGACY_FILES = [
  'bots.json',
  'config.json',
  'session-ids.json',
  'rooms.json',
  'outbox.json',
  'sync.json',
  'state.json',
  'delivered.json',
  'sessions.json',
]
const LEGACY_DIRS = ['accounts', 'sessions']

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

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
function copyDirSkipExisting(srcDir, dstDir, opts = {}, depth = 0) {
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
    if (depth === 0 && typeof opts.skipTopEntry === 'function' && opts.skipTopEntry(ent.name)) continue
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
      count += copyDirSkipExisting(src, dst, opts, depth + 1)
      continue
    }
    if (!st.isFile()) continue
    if (existsSync(dst)) continue
    if (typeof opts.filterFile === 'function' && !opts.filterFile(src, ent.name)) continue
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

function readDocFile(file) {
  if (!existsSync(file)) return { exists: false, ok: true, value: null }
  try {
    return { exists: true, ok: true, value: JSON.parse(readFileSync(file, 'utf8')) }
  } catch {
    return { exists: true, ok: false, value: null }
  }
}

/**
 * Current pack accounts that are still present and enabled. Returns null when
 * there is no current bots.json (nothing to protect), or an empty set when the
 * file exists but is unreadable/malformed so we never resurrect account data.
 */
function readCurrentActiveAccounts(pack) {
  const file = join(pack, 'bots.json')
  if (!existsSync(file)) return null
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return new Set()
  }
  if (!isPlainObject(raw) && !Array.isArray(raw)) return new Set()
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.bots) ? raw.bots : null
  if (!list) return new Set()
  const active = new Set()
  for (const row of list) {
    if (!isPlainObject(row)) continue
    const id = typeof row.id === 'string' ? row.id : ''
    if (!id || row.enabled === false) continue
    active.add(id)
  }
  return active
}

/** Filters account-scoped keys out of a legacy JSON file during repair only. */
function sanitizeLegacyFile(name, buffer, activeAccounts, channel) {
  if (!activeAccounts) return buffer
  let doc
  try {
    doc = JSON.parse(buffer.toString('utf8'))
  } catch {
    return buffer
  }
  let next = doc
  if (name === 'state.json') {
    if (isPlainObject(doc) && isPlainObject(doc.bots)) {
      const bots = {}
      for (const [key, value] of Object.entries(doc.bots)) {
        if (activeAccounts.has(key)) bots[key] = value
      }
      next = { ...doc, bots }
    }
  } else if (name === 'sync.json') {
    if (isPlainObject(doc) && isPlainObject(doc.offsets)) {
      const offsets = {}
      for (const [key, value] of Object.entries(doc.offsets)) {
        if (activeAccounts.has(key)) offsets[key] = value
      }
      next = { ...doc, offsets }
    }
  } else if (name === 'delivered.json') {
    if (isPlainObject(doc) && Array.isArray(doc.ids)) {
      const ids = doc.ids.filter(
        (id) => typeof id !== 'string' || !id.includes('|') || activeAccounts.has(id.slice(0, id.indexOf('|'))),
      )
      next = { ...doc, ids }
    }
  } else if (name === 'outbox.json') {
    const keep = (entry) =>
      !(isPlainObject(entry) && typeof entry.botId === 'string' && !activeAccounts.has(entry.botId))
    if (Array.isArray(doc)) next = doc.filter(keep)
    else if (isPlainObject(doc) && Array.isArray(doc.entries)) next = { ...doc, entries: doc.entries.filter(keep) }
  } else if (name === 'session-ids.json' || name === 'rooms.json') {
    if (isPlainObject(doc)) {
      const out = {}
      for (const [key, value] of Object.entries(doc)) {
        const parts = key.split('|')
        if (parts.length >= 4 && !activeAccounts.has(parts[2])) continue
        out[key] = value
      }
      next = out
    }
  }
  if (next === doc) return buffer
  return Buffer.from(JSON.stringify(next, null, 2), 'utf8')
}

/** Validates a legacy channel-local sessions.json before copying it. */
function sanitizeLegacySessionsFile(buffer, channel, activeAccounts) {
  let doc
  try {
    doc = JSON.parse(buffer.toString('utf8'))
  } catch {
    return null
  }
  if (!isPlainObject(doc)) return null
  if (Object.prototype.hasOwnProperty.call(doc, 'sessions') && !isPlainObject(doc.sessions)) return null
  if (!Object.prototype.hasOwnProperty.call(doc, 'sessions')) return buffer
  const sessions = {}
  for (const [sid, rec] of Object.entries(doc.sessions)) {
    if (!SESSION_ID_RE.test(sid)) continue
    if (!isPlainObject(rec) || rec.channel !== channel) continue
    if (activeAccounts && (typeof rec.botId !== 'string' || !activeAccounts.has(rec.botId))) continue
    sessions[sid] = rec
  }
  return Buffer.from(JSON.stringify({ ...doc, version: 1, sessions }, null, 2), 'utf8')
}

/**
 * The old combined store kept every channel's session contexts in one
 * `<dataRoot>/bots/channels/sessions.json`. Partition this channel's rows into
 * `<packDataDir>/sessions.json` without clobbering contexts already owned by
 * the pack. Malformed/`sessions:null` files are left untouched.
 */
function importSharedSessionContexts(root, pack, channel, activeAccounts = null) {
  const legacyRead = readDocFile(join(root, 'bots', 'channels', 'sessions.json'))
  const legacyDoc = legacyRead.ok && isPlainObject(legacyRead.value) ? legacyRead.value : null
  const legacySessions = legacyDoc && isPlainObject(legacyDoc.sessions) ? legacyDoc.sessions : {}
  const currentFile = join(pack, 'sessions.json')
  const currentRead = readDocFile(currentFile)
  let currentDoc = {}
  let existing = {}
  if (currentRead.exists) {
    if (!currentRead.ok || !isPlainObject(currentRead.value)) return 0
    currentDoc = currentRead.value
    if (Object.prototype.hasOwnProperty.call(currentDoc, 'sessions') && !isPlainObject(currentDoc.sessions)) return 0
    existing = isPlainObject(currentDoc.sessions) ? currentDoc.sessions : {}
  }
  const next = { ...existing }
  let importedContexts = 0
  for (const [sid, rec] of Object.entries(legacySessions)) {
    if (!SESSION_ID_RE.test(sid)) continue
    if (!isPlainObject(rec) || rec.channel !== channel) continue
    if (activeAccounts && (typeof rec.botId !== 'string' || !activeAccounts.has(rec.botId))) continue
    if (Object.prototype.hasOwnProperty.call(existing, sid)) continue
    next[sid] = rec
    importedContexts++
  }
  if (importedContexts > 0) {
    writeAtomic(currentFile, JSON.stringify({ ...currentDoc, version: 1, sessions: next }, null, 2))
  }
  return importedContexts
}

/**
 * Runs the v1 legacy migration once (guarded by `<packDataDir>/migrated-v1.json`).
 * Older markers receive one additive repair pass guarded by the repair marker.
 * Returns a summary; never throws for malformed legacy files.
 */
export function migrateLegacyTelegramData({ dataRoot, packDataDir } = {}) {
  const root = String(dataRoot || '')
  const pack = String(packDataDir || '')
  if (!root || !pack) {
    return { skipped: true, reason: 'missing-paths', copied: [], importedBindings: 0, importedContexts: 0 }
  }

  const markerFile = join(pack, MARKER)
  const repairMarkerFile = join(pack, REPAIR_MARKER)
  const markerExists = existsSync(markerFile)
  const repairMarkerExists = existsSync(repairMarkerFile)
  if (markerExists && repairMarkerExists) {
    return { skipped: true, reason: 'already-migrated', copied: [], importedBindings: 0, importedContexts: 0 }
  }

  const isRepair = markerExists && !repairMarkerExists
  mkdirSync(pack, { recursive: true })
  const legacyDir = join(root, 'bots', 'channels', 'telegram')
  const legacyPresent = existsSync(legacyDir)
  const copied = []
  const activeAccounts = isRepair ? readCurrentActiveAccounts(pack) : null

  if (legacyPresent) {
    for (const name of LEGACY_FILES) {
      if (isRepair && name === 'bots.json') continue
      const src = join(legacyDir, name)
      const dst = join(pack, name)
      if (!existsSync(src) || existsSync(dst)) continue
      try {
        if (!lstatSync(src).isFile()) continue
        const raw = readFileSync(src)
        let content
        if (name === 'sessions.json') {
          content = sanitizeLegacySessionsFile(raw, 'telegram', isRepair ? activeAccounts : null)
          if (content === null) continue
        } else {
          content = isRepair ? sanitizeLegacyFile(name, raw, activeAccounts, 'telegram') : raw
        }
        writeAtomic(dst, content)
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
        const opts = {}
        if (isRepair) {
          if (name === 'accounts' && activeAccounts) {
            opts.skipTopEntry = (entryName) => !activeAccounts.has(entryName)
          } else if (name === 'sessions' && activeAccounts) {
            opts.filterFile = (file) => {
              const rec = readJsonSafe(file)
              if (!isPlainObject(rec)) return true
              if (typeof rec.botId !== 'string' || !rec.botId) return true
              return activeAccounts.has(rec.botId)
            }
          }
        }
        copyDirSkipExisting(src, dst, opts)
        copied.push(`${name}/`)
      } catch {
        /* skip unreadable legacy dir */
      }
    }
  }

  const importedContexts = importSharedSessionContexts(
    root,
    pack,
    'telegram',
    isRepair ? activeAccounts : null,
  )

  // Import host bindings where channel === 'telegram' into the pack-local
  // bindings file. `<dataRoot>/bots/channels/bindings.json` stays untouched.
  // The repair pass deliberately never replays legacy bindings.
  let importedBindings = 0
  if (!isRepair) {
    const legacyBindings = readJsonSafe(join(root, 'bots', 'channels', 'bindings.json'))
    const legacyRows = Array.isArray(legacyBindings?.bindings) ? legacyBindings.bindings : []
    if (legacyRows.length > 0) {
      const existing = readBindings(pack)
      const existingAccounts = new Set(existing.map((b) => b.accountId))
      for (const row of legacyRows) {
        if (!row || typeof row !== 'object' || row.channel !== 'telegram') continue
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
  }

  try {
    if (isRepair) {
      writeAtomic(
        repairMarkerFile,
        JSON.stringify(
          {
            version: 1,
            repairedAt: Date.now(),
            legacyPresent,
            copied,
            importedContexts,
          },
          null,
          2,
        ),
      )
    } else {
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
      writeAtomic(
        repairMarkerFile,
        JSON.stringify(
          {
            version: 1,
            completedAt: Date.now(),
            initialMigration: true,
          },
          null,
          2,
        ),
      )
    }
  } catch {
    /* a marker write failure is not fatal for the copied files */
  }

  if (isRepair) {
    return { skipped: false, repaired: true, legacyPresent, copied, importedBindings: 0, importedContexts }
  }
  return { skipped: false, legacyPresent, copied, importedBindings, importedContexts }
}

export { MARKER }
