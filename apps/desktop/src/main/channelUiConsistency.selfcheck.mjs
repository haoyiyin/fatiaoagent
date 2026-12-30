#!/usr/bin/env node
// channelUiConsistency.selfcheck — the channel architecture after Lane 1A.
//
// External IM channels (QQ / Telegram / WeChat) are standalone Community Market
// plugins. The desktop host keeps ONLY the protocol-agnostic bridge, so this gate
// polices the boundary in both directions:
//
//   1. ZERO channel packs (and the retired `agents` pack) in
//      `apps/desktop/resources/plugins/` — nothing channel-shaped may ship in
//      the desktop or WebUI installer;
//   2. ZERO protocol implementations under `apps/desktop/src/main/bots/channels/`
//      (`qq/`, `telegram/`, `wechat/`, `shared/`, `staticChannels.ts`,
//      `manager.ts`, `ipc.ts`, …);
//   3. `hostBridge.ts` is the one seam: `registerChannel`, the three new host
//      services, and the bot lifecycle events channel packs need;
//   4. `preload/index.ts` no longer exposes the legacy `channels:` IPC block;
//   5. `seedPlugins.ts` does NOT tombstone qq/telegram/wechat — they are active
//      market plugins and retiring them would delete users' installations.
//
// Fully offline: source text + filesystem checks; nothing connects.
//
// Run: node --import tsx apps/desktop/src/main/channelUiConsistency.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..')
const PACKS = join(DESKTOP, 'resources', 'plugins')
const CHANNELS = join(HERE, 'bots', 'channels')
const CHANNEL_PACKS = ['qq-channel', 'telegram-channel', 'wechat-channel']

let pass = 0
let fail = 0
const failures = []
function ok(cond, name, detail) {
  if (cond) {
    pass += 1
    console.log(`ok - ${name}`)
    return
  }
  fail += 1
  failures.push(name)
  console.error(`FAIL - ${name}${detail ? `: ${detail}` : ''}`)
}
const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

// ── (1) no channel pack ships in the desktop bundle ─────────────────────────

for (const slug of [...CHANNEL_PACKS, 'agents', 'agent-bot', 'feishu-channel', 'signal-channel', 'qq', 'telegram', 'wechat']) {
  ok(!existsSync(join(PACKS, slug)), `resources/plugins/${slug} must not exist`)
}

// ── (2) no host protocol implementation survives ────────────────────────────

for (const dir of ['qq', 'telegram', 'wechat', 'shared']) {
  ok(!existsSync(join(CHANNELS, dir)), `bots/channels/${dir}/ must not exist`)
}
for (const file of [
  'staticChannels.ts',
  'manager.ts',
  'ipc.ts',
  'registry.js',
  'bindings.js',
  'channelset.js',
  'channelCopy.js',
  'onboarding.js',
  'sessionmap-core.js',
  'sessiontitle.js',
  'filekey.js',
  'qr.js',
  'CONTRACT.md',
  'hostChannels.selfcheck.mjs',
]) {
  ok(!existsSync(join(CHANNELS, file)), `bots/channels/${file} must not exist`)
}
// The only remaining files are the slim bridge + its selfchecks.
const survivors = readdirSync(CHANNELS).sort()
ok(
  survivors.every((name) =>
    ['agentBridge.ts', 'agentBridge.selfcheck.mjs', 'approvalBridge.ts', 'approvalBridge.selfcheck.mjs'].includes(name),
  ),
  'bots/channels contains only the slim bridge',
  survivors.join(', '),
)
ok(existsSync(join(CHANNELS, 'agentBridge.ts')), 'agentBridge.ts must survive')
ok(existsSync(join(CHANNELS, 'approvalBridge.ts')), 'approvalBridge.ts must survive')

// ── (3) hostBridge is the one channel seam ──────────────────────────────────

{
  const src = stripComments(read(join(HERE, 'plugins', 'hostBridge.ts')))
  ok(/registerChannel\s*\(/.test(src), 'hostBridge exposes bridge.registerChannel')
  ok(/interface PluginChannelAdapter|type PluginChannelAdapter/.test(src), 'PluginChannelAdapter is declared')
  ok(/export function getRegisteredChannelAdapter/.test(src), 'getRegisteredChannelAdapter is exported')
  ok(/export function listRegisteredChannelAdapters/.test(src), 'listRegisteredChannelAdapters is exported')
  for (const name of ['botsList', 'botGet', 'channelApproval']) {
    ok(
      new RegExp(`HOST_SERVICE_ALLOWLIST[^\\n]*'${name}'`).test(src),
      `HOST_SERVICE_ALLOWLIST admits ${name} on ONE line`,
    )
  }
  for (const type of ['bot-deleted', 'bot-updated', 'bot-plugin-changed']) {
    ok(src.includes(`'${type}'`), `PluginLifecycleEvent declares ${type}`)
  }
  // The bridge must not smuggle a protocol implementation back in.
  ok(!/bots\/channels\/(manager|registry|staticChannels)/.test(src), 'hostBridge must not import a host channel manager')
}

{
  const src = stripComments(read(join(CHANNELS, 'agentBridge.ts')))
  ok(!/from '\.\/manager'/.test(src), 'agentBridge must not import ./manager')
  ok(/getRegisteredChannelAdapter/.test(src), 'agentBridge resolves adapters by channel id')
  ok(/listRegisteredChannelAdapters/.test(src), 'agentBridge can iterate registered adapters')
  ok(/setChannelBridgeDataRoot/.test(src), 'agentBridge exposes setChannelBridgeDataRoot')
  ok(/channel\.send_file/.test(src), 'agentBridge still registers channel.send_file')
  const description = /description:\s*'([^']+)'/.exec(src)
  ok(
    description && /external IM channel/.test(description[1]),
    'channel.send_file describes itself protocol-agnostically',
  )
}

// ── (4) the preload no longer exposes the retired channel IPC ───────────────

{
  const preload = read(join(DESKTOP, 'src', 'preload', 'index.ts'))
  ok(!/channels:\s*\{/.test(preload), 'preload has no legacy channels block')
  ok(!/channels:catalog|channels:status|channels:bind|channels:service|channels:statusForBot|channels:onboarding/.test(preload), 'preload names no legacy channels:* channel')
  ok(!/channels:changed/.test(preload), 'preload does not listen on channels:changed')
}

// ── (5) active channel packs are never tombstoned / parked ──────────────────

{
  const raw = read(join(HERE, 'seedPlugins.ts'))
  const src = stripComments(raw)
  const block = /RETIRED_BUNDLED_SLUGS[\s\S]*?new Set\(\[([\s\S]*?)\]\)/.exec(src)
  ok(block, 'RETIRED_BUNDLED_SLUGS must be a Set literal')
  const retired = block ? block[1] : ''
  for (const slug of CHANNEL_PACKS) {
    ok(
      !new RegExp(`'${slug}'`).test(retired),
      `${slug} must NOT be in RETIRED_BUNDLED_SLUGS`,
    )
  }
  ok(/'feishu-channel'/.test(retired), 'feishu-channel is still retired')
  ok(/'signal-channel'/.test(retired), 'signal-channel is still retired')
  ok(/'agents'/.test(retired), 'the retired agents pack is still tombstoned')
  // The comment must explain WHY the three channel slugs are absent.
  ok(
    /Community Market/.test(raw) && /ACTIVE standalone/.test(raw),
    'seedPlugins documents why external channel packs are not retired',
  )
}

// ── (6) main/index wires the bridge, not the deleted gateway ────────────────

{
  const index = stripComments(read(join(HERE, 'index.ts')))
  ok(!/registerChannelsIpc/.test(index), 'main/index.ts must not call registerChannelsIpc')
  ok(!/shutdownChannelManager/.test(index), 'main/index.ts must not call shutdownChannelManager')
  ok(/setChannelBridgeDataRoot\(\(\) => dataRoot\)/.test(index), 'main/index.ts publishes the bridge data root')
  ok(/registerChannelTools\(\)/.test(index), 'main/index.ts keeps channel.send_file')
}

// ── (7) bot lifecycle emits the three channel-pack events ───────────────────

{
  const hooks = stripComments(read(join(HERE, 'bots', 'hooks.ts')))
  ok(/type:\s*'bot-deleted'/.test(hooks), 'bots/hooks.ts emits bot-deleted')
  const ipc = stripComments(read(join(HERE, 'bots', 'ipc.ts')))
  ok(/type:\s*'bot-updated'/.test(ipc), 'bots/ipc.ts emits bot-updated after updateBot')
  const store = stripComments(read(join(HERE, 'pluginsStore.ts')))
  ok(/type:\s*'bot-plugin-changed'/.test(store), 'pluginsStore.ts emits bot-plugin-changed on a per-bot toggle')
  ok(/export function isPluginEnabledForBot/.test(store), 'pluginsStore exports isPluginEnabledForBot')
}

console.log(`\nchannelUiConsistency: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
}
process.exit(fail === 0 ? 0 : 1)
