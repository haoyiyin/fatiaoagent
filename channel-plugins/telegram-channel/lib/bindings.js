// bindings.js — which host Fatiao Bot owns which Telegram channel account.
//
// Standalone channel-pack contract (v1):
//   { version: 1, bindings: [{ accountId, botId }] }
//
// One host bot may own MULTIPLE Telegram accounts (no single-channel-per-bot limit).
// One Telegram account belongs to AT MOST ONE host bot: binding it again MOVES it to
// the new bot cleanly. Reads are fresh from disk on every call so a second seat
// never trusts a stale cache. Writes are atomic (tmp + renameSync).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const ACCOUNT_ID_MAX = 128

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Account ids become record keys / path-ish labels: no separators, no '..'. */
export function isSafeAccountId(value) {
  const id = str(value)
  if (id === '' || id.length > ACCOUNT_ID_MAX) return false
  if (id !== id.trim()) return false
  if (id.includes('..') || /[/\\\0]/.test(id)) return false
  if (id === '.' || id === '..') return false
  return true
}

export function isSafeBotId(value) {
  return SAFE_BOT_ID.test(str(value))
}

function bindingsFile(packDataDir) {
  return join(String(packDataDir), 'bindings.json')
}

export function isValidBinding(b) {
  return Boolean(
    b &&
      typeof b === 'object' &&
      isSafeAccountId(b.accountId) &&
      isSafeBotId(b.botId),
  )
}

/**
 * Collapse a hand-edited/corrupt list onto the v1 invariant. First row of an
 * account wins; multiple rows for the same bot are legal and preserved.
 */
function collapse(list) {
  const out = []
  const seenAccounts = new Set()
  for (const entry of Array.isArray(list) ? list : []) {
    const b = { accountId: str(entry?.accountId), botId: str(entry?.botId) }
    if (!isValidBinding(b)) continue
    if (seenAccounts.has(b.accountId)) continue // one account, one host bot
    seenAccounts.add(b.accountId)
    out.push(b)
  }
  return out
}

export function readBindings(packDataDir) {
  const file = bindingsFile(packDataDir)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  return collapse(raw?.bindings)
}

export function writeBindings(packDataDir, bindings) {
  const file = bindingsFile(packDataDir)
  mkdirSync(dirname(file), { recursive: true })
  const out = collapse(bindings)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, bindings: out }, null, 2), 'utf8')
  renameSync(tmp, file)
  return out
}

export function listBindings(packDataDir) {
  return readBindings(packDataDir)
}

/** The binding row for one Telegram account, or null. */
export function bindingForAccount(packDataDir, accountId) {
  const id = str(accountId)
  if (!isSafeAccountId(id)) return null
  return readBindings(packDataDir).find((b) => b.accountId === id) || null
}

/** Every Telegram account bound to one host bot (0..N rows). */
export function bindingsForBot(packDataDir, botId) {
  const id = str(botId)
  if (!isSafeBotId(id)) return []
  return readBindings(packDataDir).filter((b) => b.botId === id)
}

/**
 * Binds one Telegram account to a host bot. Any previous row for that account is
 * replaced (move on re-bind); other accounts of either bot are untouched.
 */
export function bindAccount(packDataDir, { accountId, botId } = {}) {
  const row = { accountId: str(accountId), botId: str(botId) }
  if (!isValidBinding(row)) {
    throw new Error('绑定参数不合法（需要合法的 accountId / botId）')
  }
  const rest = readBindings(packDataDir).filter((b) => b.accountId !== row.accountId)
  writeBindings(packDataDir, [...rest, row])
  return row
}

/** Removes the binding for one Telegram account; no-op when it was not bound. */
export function unbindAccount(packDataDir, accountId) {
  const id = str(accountId)
  return writeBindings(
    packDataDir,
    readBindings(packDataDir).filter((b) => b.accountId !== id),
  )
}

/** Removes every binding owned by one host bot; returns the removed rows. */
export function unbindAllForBot(packDataDir, botId) {
  const id = str(botId)
  const before = readBindings(packDataDir)
  const removed = before.filter((b) => b.botId === id)
  if (removed.length > 0) {
    writeBindings(packDataDir, before.filter((b) => b.botId !== id))
  }
  return removed
}
