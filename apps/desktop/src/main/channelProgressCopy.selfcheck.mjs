// channelProgressCopy.selfcheck — progress narration is host-owned, one answer.
//
// Before Lane 1A the retired `agents` pack let every adapter read a per-bot
// `replyProgress` and word its own progress lines. External channels are
// standalone plugins now, but the host still decides the LEVEL the bridge hands
// to a channel adapter (`hookCtx.progress`). This gate pins that:
//
//   1. no host channel adapter decides a level — the host default is `off`;
//   2. the host `BotRecord` still cannot store a `replyProgress` field;
//   3. `agentBridge` maps only the known levels and falls back to `off`;
//   4. no per-channel protocol implementation (or level picker) is bundled;
//   5. channel-facing progress copy lives in the channel packs, never the host.
//
// Fully offline: source text only.
//
// Run: node --import tsx apps/desktop/src/main/channelProgressCopy.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..')
const CHANNELS = join(HERE, 'bots', 'channels')
const PACKS = join(DESKTOP, 'resources', 'plugins')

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

// ── (1) the host adapter resolves progress, not a per-bot field ─────────────

{
  const bridge = stripComments(read(join(CHANNELS, 'agentBridge.ts')))
  ok(bridge !== '', 'agentBridge.ts must exist')
  ok(/function progressLevelForBot/.test(bridge), 'agentBridge.ts maps bot records to a level')
  ok(/return 'off'/.test(bridge), "the host default level is 'off'")
  ok(/progressLevelForBot\(agent\)/.test(bridge), 'the observer hands the level to every hook ctx')
}

// ── (2) the host Bot record cannot store a per-bot level ───────────────────

{
  const types = stripComments(read(join(HERE, 'bots', 'types.ts')))
  ok(types !== '', 'bots/types.ts must exist')
  ok(!/replyProgress/.test(types), 'the host Bot record must not carry replyProgress')
  ok(/export interface BotRecord\b/.test(types), 'the Bot record is still declared here')
  const store = stripComments(read(join(HERE, 'bots', 'store.ts')))
  ok(!/replyProgress/.test(store), 'bots/store.ts must not persist replyProgress')
}

// ── (3) the level vocabulary is bounded ────────────────────────────────────

{
  const src = stripComments(read(join(CHANNELS, 'agentBridge.ts')))
  ok(/value === 'chat'\s*\|\|\s*value === 'verbose'/.test(src), "only 'chat' and 'verbose' are accepted levels")
  ok(/return 'off'/.test(src), "everything else falls back to 'off'")
}

// ── (4) no bundled channel transport decides a level ───────────────────────

{
  for (const dir of ['qq', 'telegram', 'wechat']) {
    ok(!existsSync(join(CHANNELS, dir)), `the host must not bundle a ${dir} adapter`)
  }
  for (const slug of ['qq-channel', 'telegram-channel', 'wechat-channel']) {
    ok(!existsSync(join(PACKS, slug)), `${slug} must not ship in resources/plugins`)
  }
  ok(!existsSync(join(CHANNELS, 'registry.js')), 'the retired registry.js must stay deleted')
  ok(!existsSync(join(CHANNELS, 'manager.ts')), 'the retired manager.ts must stay deleted')
}

// ── (5) host has no product copy for progress; channel packs own it ────────

{
  let hostCopy = false
  for (const name of ['agentBridge.ts', 'approvalBridge.ts']) {
    // TypeScript only — the host bridge must not grow channel-specific prose.
    const src = stripComments(read(join(CHANNELS, name)))
    if (/progressLabel/.test(src)) hostCopy = true
  }
  ok(!hostCopy, 'channel progress copy lives in the channel packs, not the host bridge')
}

console.log(`\nchannelProgressCopy: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
}
process.exit(fail === 0 ? 0 : 1)
