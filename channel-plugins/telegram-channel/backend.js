// backend.js — standalone `telegram-channel` plugin backend (Fatiao plugin API 2).
//
// The pack is completely self-contained under channel-plugins/telegram-channel:
// credentials, bot/account records, sticky session maps, outbox and the Telegram
// Bot API client all live in this folder + the pack's own data dir:
//
//   <dataRoot>/agent/plugins/telegram-channel/data/
//
// The main seat's plugin bridge carries NO `dataRoot`, so the host pushes it
// through the `setDataRoot` service after register/reload; `FATIAO_DATA_ROOT`
// is the fallback. The legacy `<dataRoot>/bots/channels/telegram/` store is
// migrated READ-ONLY once (migration.js) so rollback never loses data.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { migrateLegacyTelegramData } from './migration.js'
import { createRuntime, promptAppendix, id as CHANNEL } from './telegram/index.js'
import {
  bindAccount as bindAccountRow,
  bindingsForBot,
  readBindings,
  unbindAccount,
  unbindAllForBot,
} from './lib/bindings.js'
import {
  clearSessionContextsFor,
  countSessionContextsFor,
  createStickyStore,
  isMainChatId,
  mainChatIdForBot,
  readSessionContext,
  rememberSessionContext,
  roomKeyFor,
} from './lib/sessionmap-core.js'

export const PACK_SLUG = 'telegram-channel'
export const PACK_ID = PACK_SLUG
export const CHANNEL_ID = CHANNEL
export { promptAppendix, createRuntime }

const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const EVENTS_RING_MAX = 100

// ── module state ────────────────────────────────────────────────────────────

let BRIDGE = null
let DATA_ROOT = null
let PACK_DATA_DIR = null
let runtime = null
let sticky = null
const HOST_BOTS = new Map()
const eventsRing = []

function str(v) {
  return typeof v === 'string' ? v : ''
}

function logLine(line) {
  try {
    console.warn(`[${PACK_SLUG}] ${String(line)}`)
  } catch {
    /* logging must never break the pack */
  }
}

function pickRoot(args) {
  if (typeof args === 'string') return args.trim()
  if (args && typeof args === 'object') {
    const r =
      (typeof args.root === 'string' && args.root.trim()) ||
      (typeof args.dataRoot === 'string' && args.dataRoot.trim()) ||
      ''
    if (r) return r
  }
  return ''
}

function resolveRoot() {
  if (DATA_ROOT && DATA_ROOT.trim()) return DATA_ROOT.trim()
  const env = process.env.FATIAO_DATA_ROOT
  if (typeof env === 'string' && env.trim()) return env.trim()
  return ''
}

export function packDataDirFor(dataRoot) {
  return join(String(dataRoot), 'agent', 'plugins', PACK_SLUG, 'data')
}

// ── host bot cache + bindings ───────────────────────────────────────────────

async function refreshHostBots() {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
    return [...HOST_BOTS.values()]
  }
  try {
    const raw = await BRIDGE.host.call('botsList')
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : null
    if (list) {
      HOST_BOTS.clear()
      for (const bot of list) {
        if (!bot || typeof bot !== 'object' || typeof bot.id !== 'string' || !bot.id) continue
        HOST_BOTS.set(bot.id, { ...bot })
      }
    }
  } catch (e) {
    logLine(`botsList failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  return [...HOST_BOTS.values()]
}

async function getHostBot(botId) {
  const id = str(botId).trim()
  if (!id) return null
  if (BRIDGE && BRIDGE.host && typeof BRIDGE.host.call === 'function') {
    try {
      const bot = await BRIDGE.host.call('botGet', { botId: id })
      if (bot && typeof bot === 'object' && typeof bot.id === 'string') {
        HOST_BOTS.set(bot.id, { ...bot })
        return bot
      }
    } catch (e) {
      logLine(`botGet(${id}) failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return HOST_BOTS.get(id) || null
}

function hostBotIdForAccount(accountId) {
  if (!PACK_DATA_DIR) return null
  const row = readBindings(PACK_DATA_DIR).find((b) => b.accountId === str(accountId))
  return row?.botId || null
}

/** Fail-closed resolution: unbound, missing host bot or plugin disabled → null. */
function resolveHostBotForAccount(accountId) {
  const id = hostBotIdForAccount(accountId)
  if (!id) return null
  const bot = HOST_BOTS.get(id)
  if (!bot) return null
  if (bot.pluginEnabled === false) return null
  return bot
}

function pushEvent(event) {
  try {
    if (!event || typeof event !== 'object') return
    const rec = { ts: Date.now(), ...event }
    eventsRing.push(rec)
    if (eventsRing.length > EVENTS_RING_MAX) eventsRing.splice(0, eventsRing.length - EVENTS_RING_MAX)
  } catch {
    /* diagnostics only */
  }
}

// ── runtime bootstrap ───────────────────────────────────────────────────────

function buildDeps(root, packDir) {
  return {
    dataRoot: root,
    dataDir: () => packDir,
    log: (line) => logLine(line),
    warn: (line) => logLine(line),
    hostRequire: (modId) => BRIDGE.require(modId),

    // The pack-level master switch no longer exists separately; the channel's
    // own config.json (store) is the source of truth.
    readConfig: () => ({ enabled: true }),

    refreshBots: refreshHostBots,
    listBots: refreshHostBots,
    getBot: getHostBot,
    resolveAgentForBot: (channel, accountId) =>
      str(channel) === CHANNEL || !channel ? resolveHostBotForAccount(accountId) : null,
    hostBotIdForAccount,
    bindingsForBot: (botId) => bindingsForBot(packDir, botId),
    bindAccount: (accountId, botId) => bindAccountRow(packDir, { accountId, botId }),
    unbindAccount: (accountId) => unbindAccount(packDir, accountId),

    roomKeyFor,
    sessionIdFor: (roomKey, _channel) => {
      const key = str(roomKey)
      const sep = key.indexOf('|')
      if (sep > 0) {
        const prefix = key.slice(0, sep)
        // Route every channel room into the owning host bot's main chat so IM
        // and desktop share the same session/memory. Opaque test keys keep the
        // sticky id fallback.
        if (prefix === 'default' || SAFE_BOT_ID.test(prefix)) return mainChatIdForBot(prefix)
      }
      return sticky.sessionId(roomKey)
    },
    rememberSessionId: (roomKey, sessionId) => sticky.remember(roomKey, sessionId),
    rotateRoom: (roomKey) => sticky.rotate(roomKey),

    rememberSession: (record) => rememberSessionContext(packDir, record),
    sessionContext: (sessionId) => readSessionContext(packDir, sessionId),
    sessionCount: (channel, accountId) =>
      countSessionContextsFor(packDir, { channel, botId: accountId }),
    clearSessionContexts: (filter) => clearSessionContextsFor(packDir, filter),

    ensureSession: async (sessionId, firstMessage, target) => {
      const hostBotId = str(target?.agent?.id)
      const mainChat = isMainChatId(sessionId)
      let res
      try {
        res = await BRIDGE.host.call('ensureSessionDir', {
          sessionId,
          ...(mainChat ? {} : { firstMessage }),
          ...(hostBotId ? { botId: hostBotId } : {}),
        })
      } catch (e) {
        logLine(`ensureSessionDir failed: ${e instanceof Error ? e.message : String(e)}`)
        res = { sessionId }
      }
      const finalId = str(res?.sessionId) || sessionId
      if (!mainChat && hostBotId) {
        const title = str(target?.agent?.name || target?.agent?.id).trim()
        if (title && typeof BRIDGE?.host?.call === 'function') {
          void BRIDGE.host.call('setSessionTitle', { sessionId: finalId, title }).catch(() => {})
        }
      }
      return res || { sessionId }
    },

    runAgent: async ({ sessionId, goal, attachments, agent, room } = {}) => {
      const botId = str(agent?.id)
      if (!botId) throw new Error('telegram-channel: runAgent called without a resolved host bot')
      const channelContext =
        room && typeof room === 'object' ? { ...room, sessionId, agentId: botId } : undefined
      if (channelContext) {
        try {
          rememberSessionContext(packDir, channelContext)
        } catch {
          /* best-effort context; the run still proceeds */
        }
      }
      return BRIDGE.host.call('agentRun', {
        sessionId,
        goal,
        attachments: Array.isArray(attachments) ? attachments : [],
        botId,
        ...(channelContext ? { channelContext } : {}),
      })
    },

    cancelAgent: async (sessionId) => {
      try {
        return await BRIDGE.host.call('agentCancel', { sessionId })
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) }
      }
    },
    progressLevelFor: (agent) => str(agent?.progressLevel) || 'off',

    handleApprovalReply: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      if (typeof BRIDGE?.host?.call !== 'function') return { handled: false }
      try {
        return await BRIDGE.host.call('channelApproval', {
          action: 'handleReply',
          channel: CHANNEL,
          botId: a.botId,
          peerKey: a.peerKey,
          text: a.text,
          ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        })
      } catch {
        return { handled: false }
      }
    },
    handleApprovalAction: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      if (typeof BRIDGE?.host?.call !== 'function') return { handled: false }
      try {
        return await BRIDGE.host.call('channelApproval', {
          action: 'handleAction',
          channel: CHANNEL,
          botId: a.botId,
          peerKey: a.peerKey,
          requestId: a.requestId,
          choice: a.choice,
          reason: a.reason,
          ...(a.callbackData ? { callbackData: a.callbackData } : {}),
          ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        })
      } catch {
        return { handled: false }
      }
    },
    setApprovalMessageMeta: async (requestId, meta) => {
      if (typeof BRIDGE?.host?.call !== 'function') return
      try {
        await BRIDGE.host.call('channelApproval', {
          action: 'setMessageMeta',
          requestId,
          meta: meta && typeof meta === 'object' ? meta : {},
        })
      } catch {
        /* metadata is best-effort */
      }
    },

    releaseBindingForAccount: (channel, accountId, opts = {}) => {
      if (channel && channel !== CHANNEL) return { released: false }
      const row = readBindings(packDir).find((b) => b.accountId === str(accountId))
      if (!row) return { released: false }
      try {
        unbindAccount(packDir, accountId)
      } catch {
        /* best-effort */
      }
      pushEvent({
        channel: CHANNEL,
        kind: 'unbound',
        detail: str(opts?.detail) || `account ${accountId} released`,
        botId: accountId,
      })
      return { released: true, fromBotId: row.botId }
    },

    onInbound: (event) => pushEvent(event),
    notifyChange: (event) => pushEvent(event),
  }
}

async function stopRuntime() {
  if (!runtime) return
  try {
    await runtime.stop()
  } catch (e) {
    logLine(`runtime stop failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function initForRoot(root) {
  const clean = str(root).trim()
  if (!clean) throw new Error('telegram-channel: dataRoot is required')
  const packDir = packDataDirFor(clean)
  mkdirSync(packDir, { recursive: true })

  if (runtime && DATA_ROOT === clean && PACK_DATA_DIR === packDir) {
    // Same root: idempotent; re-run migration only as a cheap marker check.
    migrateLegacyTelegramData({ dataRoot: clean, packDataDir: packDir })
    return runtime
  }

  if (runtime) {
    try {
      void runtime.stop()
    } catch {
      /* best-effort stop of previous root's runtime */
    }
  }
  runtime = null
  DATA_ROOT = clean
  PACK_DATA_DIR = packDir
  HOST_BOTS.clear()
  eventsRing.length = 0

  const migration = migrateLegacyTelegramData({ dataRoot: DATA_ROOT, packDataDir: PACK_DATA_DIR })

  sticky = createStickyStore({
    sessionIdsFile: join(PACK_DATA_DIR, 'session-ids.json'),
    roomsFile: join(PACK_DATA_DIR, 'rooms.json'),
  })
  runtime = createRuntime(buildDeps(DATA_ROOT, PACK_DATA_DIR))
  runtime.__migration = migration
  return runtime
}

function ensureRuntime() {
  if (runtime) return runtime
  const root = resolveRoot()
  if (!root) throw new Error('telegram-channel: dataRoot not initialized')
  return initForRoot(root)
}

// ── service implementations ─────────────────────────────────────────────────

function channelAccountIdOf(args) {
  const a = args && typeof args === 'object' ? args : {}
  return str(a.accountId || a.channelBotId || a.id || a.botId).trim()
}

function decorateStatus(status, args) {
  const bindings = readBindings(PACK_DATA_DIR)
  const byAccount = new Map(bindings.map((b) => [b.accountId, b]))
  const allBots = (Array.isArray(status?.bots) ? status.bots : []).map((bot) => {
    const binding = byAccount.get(bot.id)
    const hostBotId = binding?.botId || null
    const hostBot = hostBotId ? HOST_BOTS.get(hostBotId) : null
    return {
      ...bot,
      hostBotId,
      bound: Boolean(hostBotId),
      hostBotName: str(hostBot?.name),
      hostBotEnabled: Boolean(hostBot && hostBot.pluginEnabled !== false),
    }
  })
  const filterBotId = args && typeof args === 'object' ? str(args.botId || args.hostBotId).trim() : ''
  const bots = filterBotId ? allBots.filter((b) => b.hostBotId === filterBotId) : allBots
  const outBindings = filterBotId ? bindings.filter((b) => b.botId === filterBotId) : bindings
  return {
    ...status,
    bots,
    botCount: bots.length,
    allBotCount: allBots.length,
    bindings: outBindings,
    hostBots: [...HOST_BOTS.values()],
    events: eventsRing.slice(-50),
  }
}

async function serviceGetStatus(args) {
  const rt = ensureRuntime()
  await refreshHostBots()
  return decorateStatus(rt.status(), args)
}

async function serviceListBots() {
  await refreshHostBots()
  return [...HOST_BOTS.values()]
}

async function serviceBindAccount(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const accountId = str(a.accountId || a.channelBotId || a.id).trim()
  if (!accountId) throw new Error('[E_ACCOUNT_REQUIRED] accountId is required')
  const botId = str(a.botId || a.hostBotId).trim()
  if (!botId) {
    unbindAccount(PACK_DATA_DIR, accountId)
  } else {
    await refreshHostBots()
    const bot = HOST_BOTS.get(botId) || (await getHostBot(botId))
    if (!bot) {
      const err = new Error(`[E_BOT_NOT_FOUND] host bot not found: ${botId}`)
      err.code = 'E_BOT_NOT_FOUND'
      throw err
    }
    bindAccountRow(PACK_DATA_DIR, { accountId, botId })
  }
  try {
    await rt.service('botsReconnect', { botId: accountId })
    await rt.service('sync', {})
  } catch {
    /* sync is best-effort; the binding is already persisted */
  }
  return {
    ok: true,
    accountId,
    botId: botId || null,
    bindings: readBindings(PACK_DATA_DIR),
  }
}

async function serviceBotsAdd(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const hostBotId = str(a.hostBotId || a.hostBot || a.targetBotId || a.botId).trim()
  let account
  if (a.account && typeof a.account === 'object') {
    account = { ...a.account }
  } else if (a.bot && typeof a.bot === 'object') {
    account = { ...a.bot }
  } else {
    account = {}
    for (const [k, v] of Object.entries(a)) {
      if (
        k === 'hostBotId' ||
        k === 'hostBot' ||
        k === 'targetBotId' ||
        k === 'botId' ||
        k === 'accountId' ||
        k === 'account' ||
        k === 'bot'
      ) {
        continue
      }
      account[k] = v
    }
    if (a.accountId) account.id = a.accountId
  }
  if (hostBotId) {
    await refreshHostBots()
    const bot = HOST_BOTS.get(hostBotId) || (await getHostBot(hostBotId))
    if (!bot) {
      const err = new Error(`[E_BOT_NOT_FOUND] host bot not found: ${hostBotId}`)
      err.code = 'E_BOT_NOT_FOUND'
      throw err
    }
  }
  const before = new Set(
    (rt.service('botsList', {})?.bots || []).map((b) => str(b?.id)).filter(Boolean),
  )
  const res = await rt.service('botsAdd', { bot: account })
  let accountId = str(res?.added?.id)
  if (!accountId) {
    const after = Array.isArray(res?.bots) ? res.bots : []
    accountId = str(after.find((b) => b && !before.has(str(b.id)))?.id)
  }
  if (hostBotId && accountId) {
    bindAccountRow(PACK_DATA_DIR, { accountId, botId: hostBotId })
    try {
      await rt.service('botsReconnect', { botId: accountId })
      await rt.service('sync', {})
    } catch {
      /* best-effort */
    }
  }
  return {
    ...res,
    accountId: accountId || null,
    hostBotId: hostBotId || null,
    bindings: readBindings(PACK_DATA_DIR),
  }
}

async function serviceBotsUpdate(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const accountId = channelAccountIdOf(a)
  if (!accountId) throw new Error('[E_ACCOUNT_REQUIRED] accountId is required')
  const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
  const res = await rt.service('botsUpdate', { botId: accountId, patch })
  const hostBotId = str(a.hostBotId || a.hostBot).trim()
  if (hostBotId) {
    await refreshHostBots()
    const bot = HOST_BOTS.get(hostBotId) || (await getHostBot(hostBotId))
    if (!bot) {
      const err = new Error(`[E_BOT_NOT_FOUND] host bot not found: ${hostBotId}`)
      err.code = 'E_BOT_NOT_FOUND'
      throw err
    }
    bindAccountRow(PACK_DATA_DIR, { accountId, botId: hostBotId })
    try {
      await rt.service('sync', {})
    } catch {
      /* best-effort */
    }
  }
  return { ...res, accountId, bindings: readBindings(PACK_DATA_DIR) }
}

async function serviceBotsRemove(args) {
  const rt = ensureRuntime()
  const accountId = channelAccountIdOf(args)
  let res = null
  let error = null
  try {
    res = await rt.service('botsRemove', { accountId })
  } catch (e) {
    error = e
  }
  try {
    unbindAccount(PACK_DATA_DIR, accountId)
  } catch {
    /* best-effort */
  }
  try {
    clearSessionContextsFor(PACK_DATA_DIR, { channel: CHANNEL, botId: accountId })
  } catch {
    /* best-effort */
  }
  if (error) throw error
  return {
    ...(res || { ok: true }),
    bots: rt.service('botsList', {})?.bots || [],
    bindings: readBindings(PACK_DATA_DIR),
  }
}

async function serviceBotsSetEnabled(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const accountId = channelAccountIdOf(a)
  if (!accountId) throw new Error('[E_ACCOUNT_REQUIRED] accountId is required')
  const res = await rt.service('botsSetEnabled', { botId: accountId, enabled: a.enabled === true })
  return { ...res, accountId }
}

async function serviceBotsReconnect(args) {
  const rt = ensureRuntime()
  const accountId = channelAccountIdOf(args)
  if (!accountId) throw new Error('[E_ACCOUNT_REQUIRED] accountId is required')
  const res = await rt.service('botsReconnect', { botId: accountId })
  return res
}

async function serviceBotsVerify(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const accountId = channelAccountIdOf(a)
  return rt.service('botsVerify', {
    ...(accountId ? { botId: accountId } : {}),
    ...(typeof a.token === 'string' && a.token.trim() ? { token: a.token.trim() } : {}),
  })
}

async function serviceBotsAllowPeer(args) {
  const rt = ensureRuntime()
  const a = args && typeof args === 'object' ? args : {}
  const accountId = channelAccountIdOf(a)
  const peer = str(a.peer).trim()
  return rt.service('botsAllowPeer', {
    ...(accountId ? { botId: accountId } : {}),
    ...(peer ? { peer } : {}),
  })
}

async function serviceOpenBotFather(args) {
  const rt = ensureRuntime()
  return rt.service('openBotFather', args)
}

async function serviceGlobalSet(args) {
  const rt = ensureRuntime()
  return rt.service('globalSet', args)
}

async function dispatchService(method, args, ctx) {
  const rt = ensureRuntime()
  if (method === 'sendFile') {
    const fn = rt?.tools?.['send-file']
    if (typeof fn !== 'function') throw new Error('telegram-channel: send-file tool unavailable')
    return fn(args, ctx || {})
  }
  if (method === 'getStatus' || method === 'statusForBot') return serviceGetStatus(args)
  if (method === 'listBots') return serviceListBots(args)
  if (method === 'bindAccount') return serviceBindAccount(args)
  if (method === 'botsAdd') return serviceBotsAdd(args)
  if (method === 'botsUpdate') return serviceBotsUpdate(args)
  if (method === 'botsRemove') return serviceBotsRemove(args)
  if (method === 'botsSetEnabled') return serviceBotsSetEnabled(args)
  if (method === 'botsReconnect') return serviceBotsReconnect(args)
  if (method === 'botsVerify') return serviceBotsVerify(args)
  if (method === 'botsAllowPeer') return serviceBotsAllowPeer(args)
  if (method === 'openBotFather') return serviceOpenBotFather(args)
  if (method === 'globalSet') return serviceGlobalSet(args)
  if (
    method === 'globalGet' ||
    method === 'config' ||
    method === 'status' ||
    method === 'botsList' ||
    method === 'sync' ||
    method === 'drainOutbox'
  ) {
    return rt.service(method, args)
  }
  throw new Error(`telegram-channel: unknown service method: ${String(method)}`)
}

// ── plugin register ─────────────────────────────────────────────────────────

export function register(bridge) {
  BRIDGE = bridge

  const envRoot = str(process.env.FATIAO_DATA_ROOT).trim()
  if (envRoot) DATA_ROOT = envRoot

  // First: the host re-applies the data root after every load/reload.
  bridge.registerService('setDataRoot', async (args) => {
    const root = pickRoot(args)
    if (!root) return { ok: false, message: 'dataRoot required' }
    try {
      const nextPackDir = packDataDirFor(root)
      if (runtime && (DATA_ROOT !== root || PACK_DATA_DIR !== nextPackDir)) {
        await stopRuntime()
        runtime = null
      }
      initForRoot(root)
      return { ok: true, root: DATA_ROOT, packDataDir: PACK_DATA_DIR }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  })

  // PORT A services for the pack UI. Every method name matches
  // /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/ (enforced by hostBridge).
  const methods = [
    'listBots',
    'getStatus',
    'botsAdd',
    'botsUpdate',
    'botsRemove',
    'botsSetEnabled',
    'botsReconnect',
    'botsVerify',
    'botsAllowPeer',
    'bindAccount',
    'openBotFather',
    'drainOutbox',
    'globalSet',
    // Compatibility aliases mirroring the retired channel surface.
    'globalGet',
    'config',
    'status',
    'botsList',
    'sync',
  ]
  for (const method of methods) {
    bridge.registerService(method, (args, ctx) => dispatchService(method, args, ctx))
  }

  // Register the protocol-agnostic channel adapter with the host bridge.
  // The host exposes only the appendix / hooks / sendFile / sessionContext and
  // calls back into this pack; credentials stay inside the pack.
  const adapter = {
    id: CHANNEL,
    promptAppendix,
    hooks: createAdapterHooks(),
    sendFile: (args, ctx) => dispatchService('sendFile', args, ctx),
    sessionContext: (sessionId) => {
      if (!PACK_DATA_DIR) return null
      const rec = readSessionContext(PACK_DATA_DIR, sessionId)
      if (!rec) return null
      return {
        sessionId: rec.sessionId,
        roomKey: rec.roomKey,
        agentId: rec.agentId,
        channel: rec.channel,
        botId: rec.botId,
        peerKey: rec.peerKey,
        chatId: rec.chatId,
        chatType: rec.chatType,
        messageThreadId: rec.messageThreadId || 0,
      }
    },
  }
  bridge.registerChannel(adapter)

  // Lifecycle wiring (app boot / plugin enable / per-bot plugin switches / bot deletion).
  bridge.onLifecycle(async (ev) => {
    const type = str(ev?.type)
    const slug = str(ev?.slug)
    if (
      slug &&
      slug !== PACK_SLUG &&
      (type === 'plugin-enabled' ||
        type === 'plugin-disabled' ||
        type === 'bot-plugin-changed')
    ) {
      return
    }
    try {
      if (type === 'app-ready' || type === 'plugin-enabled') {
        const current = ensureRuntime()
        await refreshHostBots()
        await current.start()
        return
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        await stopRuntime()
        return
      }
      if (type === 'bot-plugin-changed') {
        await refreshHostBots()
        const botId = str(ev?.botId).trim()
        if (botId) {
          const cur = HOST_BOTS.get(botId) || { id: botId, name: botId }
          HOST_BOTS.set(botId, { ...cur, pluginEnabled: ev?.enabled !== false })
        }
        if (runtime) await runtime.service('sync', {})
        return
      }
      if (type === 'bot-deleted') {
        const botId = str(ev?.botId).trim()
        if (!botId) return
        HOST_BOTS.delete(botId)
        if (!runtime && resolveRoot()) {
          try {
            initForRoot(resolveRoot())
          } catch {
            /* no root yet; nothing persisted to purge */
          }
        }
        if (!runtime || !PACK_DATA_DIR) return
        const rows = bindingsForBot(PACK_DATA_DIR, botId)
        for (const row of rows) {
          try {
            await runtime.service('botsRemove', { accountId: row.accountId })
          } catch {
            /* account may already be gone */
          }
          try {
            clearSessionContextsFor(PACK_DATA_DIR, { channel: CHANNEL, botId: row.accountId })
          } catch {
            /* best-effort */
          }
          try {
            unbindAccount(PACK_DATA_DIR, row.accountId)
          } catch {
            /* best-effort */
          }
        }
        try {
          unbindAllForBot(PACK_DATA_DIR, botId)
        } catch {
          /* best-effort */
        }
        try {
          await runtime.service('sync', {})
        } catch {
          /* best-effort */
        }
        return
      }
      if (type === 'bot-updated') {
        await refreshHostBots()
        if (runtime) {
          try {
            await runtime.service('sync', {})
          } catch {
            /* best-effort */
          }
        }
        return
      }
    } catch (e) {
      logLine(`lifecycle ${type} failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  })

  // Ensure runtime exists if env root was supplied; lifecycle/start still owns timers.
  if (!runtime && resolveRoot()) {
    try {
      initForRoot(resolveRoot())
    } catch (e) {
      logLine(`init failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return async () => {
    await stopRuntime()
    runtime = null
    sticky = null
    HOST_BOTS.clear()
    eventsRing.length = 0
  }
}

function createAdapterHooks() {
  // Delegate to the runtime's hook bodies; runtime may not exist until root is
  // known, so every hook resolves it lazily and fails closed.
  const callHook = (name) => async (hookCtx) => {
    if (!runtime) return undefined
    const hooks = runtime.hooks?.[name]
    if (typeof hooks !== 'function') return undefined
    try {
      return await hooks(hookCtx)
    } catch (e) {
      logLine(`hook ${name} failed: ${e instanceof Error ? e.message : String(e)}`)
      return undefined
    }
  }
  return {
    beforeAgentStart: callHook('beforeAgentStart'),
    messageEnd: callHook('messageEnd'),
    toolStart: callHook('toolStart'),
    toolEnd: callHook('toolEnd'),
    toolResult: callHook('toolResult'),
    agentSettled: callHook('agentSettled'),
    approvalPrompt: callHook('approvalPrompt'),
    approvalResolved: callHook('approvalResolved'),
  }
}
