// bots/channels/agentBridge.ts — the protocol-agnostic host ↔ channel-plugin
// bridge.
//
// External IM channels are NOT host features any more: QQ / Telegram / WeChat
// live in standalone Community Market packs and hold their own transports,
// credentials and account state. This module is the host half of the contract:
//   * `registerChannel(adapter)` (hostBridge) publishes a pack's channel;
//   * this bridge resolves the adapter owning a session context and feeds its
//     PORT B hooks (beforeAgentStart / messageEnd / toolStart / toolEnd /
//     toolResult / agentSettled / approvalPrompt / approvalResolved) in strict
//     run order;
//   * `channelPromptAppendixForSession` exposes the adapter's prompt appendix so
//     both agent seats can append it to the system prompt;
//   * `registerChannelTools` registers `channel.send_file`, routing a file to the
//     active adapter's `sendFile` for the current session.
//
// Secrets never cross this boundary: hook ctx carries only public session facts,
// and the sandboxed worker receives the public prompt appendix string only.

import { isAbsolute, resolve } from 'node:path'

import { z } from 'zod'
import type { AgentEvent } from '../../agent/types'
import { getCurrentAgentSessionId } from '../../agent/runContext'
import { getTool, register } from '../../tools/registry'
import { resolveSessionCwd } from '../../session/store'
import { isMainChatId } from '../../session/paths'
import { getBot } from '../store'
import {
  getRegisteredChannelAdapter,
  listRegisteredChannelAdapters,
  type PluginChannelHooks,
} from '../../plugins/hostBridge'
import {
  buildChannelApprovalButtons,
  clearChannelApproval,
  clearSessionChannelApprovals,
  formatChannelApprovalMarkdown,
  formatChannelApprovalPrompt,
  formatChannelApprovalResolved,
  registerChannelApproval,
  resolveApprovalLocale,
  takeChannelApprovalMessageMeta,
} from './approvalBridge'

export interface ChannelRunObserver {
  active: boolean
  channel: string
  promptAppendix: string
  onBeforeStart: () => Promise<void>
  onEvent: (event: AgentEvent) => void
  onSettled: () => Promise<void>
}

// ── Data root (for `channel.send_file` relative paths) ─────────────────────
//
// The host publishes its data root at boot (`main/index.ts`). A plain-node
// harness falls back to the env var so `resolveSessionCwd` still works without
// a ChannelManager (which no longer exists).

let dataRootFor: () => string = () => process.env.FATIAO_DATA_ROOT ?? ''

export function setChannelBridgeDataRoot(getter: () => string): void {
  dataRootFor = getter
}

function channelBridgeDataRoot(): string {
  try {
    return String(dataRootFor() || '')
  } catch {
    return ''
  }
}

// ── Run-scoped active channel context ───────────────────────────────────────
//
// Channel conversations share the Bot's main chat (`main` / `main_<botId>`) with
// the desktop UI. A persisted channel record for that id must NEVER activate
// channel hooks / prompt appendix / send_file for a desktop run. The context is
// therefore scoped to the live channel run through this in-memory map, while
// non-main sessions may still be resolved through a registered adapter.
const activeChannelContexts = new Map<
  string,
  { token: symbol; ctx: Record<string, unknown> }
>()

export function beginActiveChannelContext(
  sessionId: string,
  ctx: Record<string, unknown>,
): symbol {
  const token = Symbol('activeChannelContext')
  activeChannelContexts.set(sessionId, { token, ctx })
  return token
}

export function endActiveChannelContext(sessionId: string, token: symbol): void {
  const active = activeChannelContexts.get(sessionId)
  if (active && active.token === token) activeChannelContexts.delete(sessionId)
}

/**
 * The channel context for one session: explicit argument first, then the live
 * run-scoped map, then a registered adapter's optional `sessionContext`.
 * Desktop runs on a shared Bot main chat are always inert.
 */
export function resolveSessionContext(
  sessionId: string,
  explicitContext?: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (explicitContext && typeof explicitContext === 'object') return explicitContext
  const active = activeChannelContexts.get(sessionId)
  if (active) return active.ctx
  // Shared Bot main chat: desktop runs must never inherit a persisted channel
  // record left behind by an earlier channel conversation.
  if (isMainChatId(sessionId)) return null
  for (const { adapter } of listRegisteredChannelAdapters()) {
    try {
      const ctx = adapter.sessionContext?.(sessionId)
      if (ctx && typeof ctx === 'object') return ctx
    } catch {
      /* a broken adapter lookup must not hide the others */
    }
  }
  return null
}

/**
 * The channel system-prompt appendix for one session, or '' for a non-channel
 * session / no registered adapter. Fail-soft: never throws.
 */
export function channelPromptAppendixForSession(
  sessionId: string,
  _botId?: string,
  explicitContext?: Record<string, unknown>,
): string {
  try {
    const sessionCtx = resolveSessionContext(sessionId, explicitContext)
    if (!sessionCtx) return ''
    const channel = typeof sessionCtx.channel === 'string' ? sessionCtx.channel : ''
    if (!channel) return ''
    const adapter = getRegisteredChannelAdapter(channel)
    const appendix = adapter?.promptAppendix
    return typeof appendix === 'string' && appendix.trim() !== '' ? appendix : ''
  } catch {
    return ''
  }
}

function noOpObserver(): ChannelRunObserver {
  return {
    active: false,
    channel: '',
    promptAppendix: '',
    onBeforeStart: async () => {},
    onEvent: () => {},
    onSettled: async () => {},
  }
}

/**
 * Progress level for a run's bot, preserving the retired host registry's
 * mapping: bots report only the final result unless a record explicitly opts
 * into progress (`progressLevel` / legacy `replyProgress`).
 */
function progressLevelForBot(bot: unknown): 'off' | 'chat' | 'verbose' {
  if (!bot || typeof bot !== 'object') return 'off'
  const rec = bot as Record<string, unknown>
  const raw =
    typeof rec.progressLevel === 'string'
      ? rec.progressLevel
      : typeof rec.replyProgress === 'string'
        ? rec.replyProgress
        : typeof rec.processMessageLevel === 'string'
          ? rec.processMessageLevel
          : ''
  const value = raw.trim().toLowerCase()
  if (value === 'chat' || value === 'verbose') return value
  return 'off'
}

/**
 * Create a per-run observer bound to one session. A non-channel session, no
 * registered adapter or an adapter without hooks yields an inert observer.
 */
export function createChannelRunObserver(opts: {
  sessionId: string
  botId?: string
  cwd?: string
  channelContext?: Record<string, unknown>
}): ChannelRunObserver {
  try {
    const sessionCtxRaw = resolveSessionContext(opts.sessionId, opts.channelContext)
    if (!sessionCtxRaw || typeof sessionCtxRaw !== 'object') return noOpObserver()
    const sessionCtx = sessionCtxRaw as Record<string, unknown>
    const channel = typeof sessionCtx.channel === 'string' ? sessionCtx.channel : ''
    if (!channel) return noOpObserver()
    const adapter = getRegisteredChannelAdapter(channel)
    const hooks = adapter?.hooks as PluginChannelHooks | undefined
    if (!adapter || !hooks || typeof hooks !== 'object') return noOpObserver()

    const agentId = String(sessionCtx.agentId || opts.botId || '').trim()
    let agent: unknown = null
    if (agentId) {
      try {
        agent = getBot(channelBridgeDataRoot(), agentId) ?? null
      } catch {
        agent = null
      }
      if (agent === null) agent = { id: agentId }
    }
    const progress = progressLevelForBot(agent)

    const makeHookCtx = (event?: Record<string, unknown>): Record<string, unknown> => ({
      session: { ...sessionCtx, sessionId: opts.sessionId },
      agent,
      progress,
      api: { cwd: opts.cwd || '', sessionId: opts.sessionId, seat: 'host' },
      ...(event !== undefined ? { event } : {}),
    })

    // Every async hook runs on this serialized chain so ordering is strict and
    // agentSettled always follows every pending message/tool hook.
    let hookChain: Promise<void> = Promise.resolve()
    const enqueue = (fn: () => unknown): Promise<void> => {
      const next = hookChain.then(async () => {
        try {
          await fn()
        } catch (error) {
          try {
            console.warn(
              `[channels] hook failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          } catch {
            /* logging must never break the run */
          }
        }
      })
      hookChain = next
      return next
    }

    const channelAppendix = channelPromptAppendixForSession(
      opts.sessionId,
      opts.botId,
      opts.channelContext,
    )
    let turnText = ''
    let settled: Promise<void> | null = null
    // Original tool args keyed by toolCallId. `tool_end` may omit `call.args`,
    // and `artifact.import` auto-send needs the exact args the model passed.
    const toolArgsById = new Map<string, unknown>()

    const onBeforeStart = (): Promise<void> =>
      enqueue(() => hooks.beforeAgentStart?.(makeHookCtx()))

    const onEvent = (event: AgentEvent): void => {
      if (!event || typeof event !== 'object') return
      if (event.kind === 'assistant_text') {
        const text = typeof event.text === 'string' ? event.text : ''
        if (text) turnText += text
        return
      }
      if (event.kind === 'retry_reset') {
        turnText = ''
        return
      }
      if (event.kind === 'approval_request' && event.approvalRequest) {
        const request = event.approvalRequest
        const sessionId = String(event.sessionId || opts.sessionId || '')
        if (sessionId && request.requestId) {
          registerChannelApproval({
            sessionId,
            channel,
            botId: String(sessionCtx.botId || ''),
            peerKey: String(sessionCtx.peerKey || ''),
            request,
          })
        }
        const locale = resolveApprovalLocale()
        const buttons = buildChannelApprovalButtons(request, locale)
        const text = formatChannelApprovalPrompt(request, locale)
        const interactiveText = formatChannelApprovalPrompt(request, locale, {
          interactiveButtons: true,
        })
        const markdownText = formatChannelApprovalMarkdown(request, locale)
        enqueue(() =>
          hooks.approvalPrompt?.(
            makeHookCtx({ request, text, interactiveText, markdownText, buttons, locale }),
          ),
        )
        return
      }
      if (event.kind === 'approval_resolved' && event.approvalResolved) {
        const resolved = event.approvalResolved
        const prev = clearChannelApproval(resolved.requestId)
        if (!prev) return
        if (!prev.answeredFromChannel) {
          enqueue(() => {
            const meta = takeChannelApprovalMessageMeta(resolved.requestId) ?? prev.meta
            const text = formatChannelApprovalResolved(resolved.outcome)
            if (text || meta) {
              return hooks.approvalResolved?.(
                makeHookCtx({
                  resolved,
                  text,
                  answeredFromChannel: false,
                  meta,
                }),
              )
            }
          })
        } else if (!prev.answeredViaAction) {
          enqueue(() => {
            const meta = takeChannelApprovalMessageMeta(resolved.requestId) ?? prev.meta
            if (meta) {
              return hooks.approvalResolved?.(
                makeHookCtx({
                  resolved,
                  text: '',
                  answeredFromChannel: true,
                  meta,
                }),
              )
            }
          })
        }
        return
      }
      if (event.kind === 'tool_start') {
        const call = event.call as
          | { toolCallId?: string; name?: string; args?: unknown }
          | undefined
        const name = typeof call?.name === 'string' ? call.name : ''
        const args = call?.args ?? {}
        const callId = typeof call?.toolCallId === 'string' && call.toolCallId ? call.toolCallId : ''
        if (callId && call?.args !== undefined) toolArgsById.set(callId, call.args)
        const id = callId || 'tc'
        const pending = turnText
        if (pending.trim()) {
          turnText = ''
          const message = {
            role: 'assistant',
            content: [
              { type: 'text', text: pending },
              { type: 'toolCall', id, name, arguments: args },
            ],
          }
          enqueue(() => hooks.messageEnd?.(makeHookCtx({ message })))
        }
        enqueue(() => hooks.toolStart?.(makeHookCtx({ toolName: name, args })))
        return
      }
      if (event.kind === 'tool_end') {
        const call = event.call as
          | { toolCallId?: string; name?: string; args?: unknown }
          | undefined
        const name = typeof call?.name === 'string' ? call.name : ''
        const isError = !event.ok
        const rawResult = (event as { result?: unknown }).result
        const messageText = typeof event.message === 'string' ? event.message : ''
        const callId = typeof call?.toolCallId === 'string' && call.toolCallId ? call.toolCallId : ''
        const callInput =
          callId && toolArgsById.has(callId) ? toolArgsById.get(callId) : call?.args
        if (callId) toolArgsById.delete(callId)
        const resultForEnd =
          rawResult !== undefined && rawResult !== null
            ? rawResult
            : messageText
              ? [{ type: 'text', text: messageText }]
              : ''
        const unwrappedContent =
          rawResult && typeof rawResult === 'object' && Array.isArray((rawResult as { content?: unknown }).content)
            ? (rawResult as { content: unknown[] }).content
            : null
        const content = !isError
          ? typeof rawResult === 'string'
            ? rawResult
            : unwrappedContent !== null
              ? unwrappedContent
              : [{ type: 'text', text: JSON.stringify(rawResult ?? '') }]
          : [{ type: 'text', text: messageText }]
        enqueue(() =>
          hooks.toolEnd?.(makeHookCtx({ toolName: name, isError, result: resultForEnd })),
        )
        enqueue(() =>
          hooks.toolResult?.(
            makeHookCtx({ toolName: name, input: callInput, isError, content, details: rawResult }),
          ),
        )
      }
    }

    // Idempotent: a second call resolves the same settle promise and never
    // double-sends the final message or agentSettled.
    const onSettled = (): Promise<void> => {
      if (settled) return settled
      settled = (async () => {
        const finalText = turnText
        if (finalText.trim()) {
          turnText = ''
          const message = { role: 'assistant', content: [{ type: 'text', text: finalText }] }
          enqueue(() => hooks.messageEnd?.(makeHookCtx({ message })))
        }
        enqueue(() => hooks.agentSettled?.(makeHookCtx()))
        await hookChain
        clearSessionChannelApprovals(opts.sessionId)
      })()
      return settled
    }

    return {
      active: true,
      channel,
      promptAppendix: channelAppendix,
      onBeforeStart,
      onEvent,
      onSettled,
    }
  } catch {
    return noOpObserver()
  }
}

const SendFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe('Absolute path or session-workspace-relative path of the local file to send to the current IM chat.'),
  caption: z.string().optional().describe('Optional caption sent with the file.'),
})

const NOT_CHANNEL_MESSAGE = '当前会话不是外部渠道会话，无法通过渠道发送文件'
const SEND_FILE_UNSUPPORTED = '当前渠道不支持发送文件'

/** Idempotent host-tool registration for `channel.send_file`. */
export function registerChannelTools(): void {
  if (getTool('channel.send_file')) return
  register({
    name: 'channel.send_file',
    description:
      '在当前外部渠道会话里把本地文件发给当前聊天。仅渠道会话可用；桌面对话不可用。 / Send a local file to the current external IM channel chat. Only available in an external channel session.',
    schema: SendFileSchema,
    fn: async (args: unknown) => {
      const sessionId = getCurrentAgentSessionId()
      if (!sessionId) return { ok: false as const, message: NOT_CHANNEL_MESSAGE }
      const sessionCtx = resolveSessionContext(sessionId)
      const channel = typeof sessionCtx?.channel === 'string' ? sessionCtx.channel : ''
      if (!sessionCtx || !channel) return { ok: false as const, message: NOT_CHANNEL_MESSAGE }
      const adapter = getRegisteredChannelAdapter(channel)
      if (typeof adapter?.sendFile !== 'function') {
        return { ok: false as const, message: SEND_FILE_UNSUPPORTED }
      }
      let sendArgs = args
      const argsObj =
        args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
      const rawPath = typeof argsObj?.path === 'string' ? argsObj.path : ''
      if (rawPath && !isAbsolute(rawPath)) {
        try {
          const dataRoot = channelBridgeDataRoot()
          if (dataRoot) {
            const cwd = resolveSessionCwd(sessionId, dataRoot)
            if (cwd) sendArgs = { ...argsObj, path: resolve(cwd, rawPath) }
          }
        } catch {
          /* keep the raw path on cwd resolution failure; the channel decides */
        }
      }
      try {
        const result = await adapter.sendFile(
          sendArgs as { path: string; caption?: string },
          { sessionId },
        )
        return { ok: true as const, value: result }
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
}
