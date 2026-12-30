#!/usr/bin/env node
// channelBrands.selfcheck — the channel catalog boundary after Lane 1A.
//
// External IM channels (QQ / Telegram / WeChat / Feishu / Signal …) are plugin
// packs now. The host exposes a protocol-agnostic bridge only, so this lock pins:
//
//   (a) no channel pack and no removed adapter (feishu / signal) ships in the
//       desktop resources or the channel bridge directory;
//   (b) no Feishu/Lark service host or `lark-channel` reference survives in
//       source / scripts / resources (this file excepted);
//   (c) the channel bridge carries no per-brand code — it validates a short
//       channel id and nothing else;
//   (d) the retired host channel tree (registry / manager / staticChannels /
//       sessionmap) is gone, including its session-id producer;
//   (e) channel ids cannot collide by accident: the bridge rejects duplicates
//       from another pack.
//
// Run: node --import tsx apps/desktop/scripts/channelBrands.selfcheck.mjs

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const PACKS_DIR = join(REPO, 'apps', 'desktop', 'resources', 'plugins')
const PACK = join(REPO, 'apps', 'desktop', 'src', 'main', 'bots', 'channels')
const SELF = fileURLToPath(import.meta.url)
const OLD_PACKS = ['wechat-channel', 'telegram-channel', 'qq-channel', 'feishu-channel', 'signal-channel', 'lark-channel']

let passed = 0
let failed = 0
const fails = []
function ok(cond, name) {
  if (cond) passed++
  else {
    failed++
    fails.push(name)
  }
}
const read = (abs) => {
  try {
    return readFileSync(abs, 'utf8')
  } catch {
    return ''
  }
}
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

function walk(dir, exts, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'out' || name.startsWith('dist') || name === '.git') continue
    const abs = join(dir, name)
    let st
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(abs, exts, out)
    else if (exts.some((e) => name.endsWith(e))) out.push(abs)
  }
  return out
}

// ── (a) no channel pack or removed adapter is bundled ──────────────────────

for (const slug of OLD_PACKS) {
  ok(!existsSync(join(PACKS_DIR, slug)), `no ${slug} directory in resources/plugins`)
}
for (const dir of ['qq', 'telegram', 'wechat', 'feishu', 'signal', 'shared']) {
  ok(!existsSync(join(PACK, dir)), `the host must not bundle a ${dir}/ channel adapter`)
}
for (const file of ['registry.js', 'manager.ts', 'staticChannels.ts', 'sessionmap-core.js', 'sessiontitle.js', 'channelCopy.js', 'CONTRACT.md']) {
  ok(!existsSync(join(PACK, file)), `retired host channel file ${file} must stay deleted`)
}

// ── (b) no deleted twin references survive ─────────────────────────────────

{
  const roots = [
    join(REPO, 'apps', 'desktop', 'src'),
    join(REPO, 'apps', 'desktop', 'scripts'),
    join(REPO, 'apps', 'desktop', 'resources', 'plugins'),
    join(REPO, 'apps', 'desktop', 'resources', 'workshop'),
    join(REPO, 'apps', 'desktop', 'resources', 'skills'),
    join(REPO, 'packages'),
  ]
  const offenders = []
  for (const root of roots) {
    for (const file of walk(root, ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.json'])) {
      if (file === SELF) continue // this lock names the deleted twin on purpose
      if (read(file).includes('lark-channel')) offenders.push(file.slice(REPO.length + 1))
    }
  }
  ok(offenders.length === 0, `references to the deleted twin survive:\n    ${offenders.join('\n    ')}`)
}

// ── (c) no Feishu/Lark service host in the bridge ──────────────────────────

{
  const HOSTS = [/open\.feishu\.cn/, /open\.larksuite\.com/, /accounts\.feishu\.cn/, /accounts\.larksuite\.com/]
  const offenders = []
  for (const file of walk(PACK, ['.js', '.ts', '.mjs'])) {
    if (file.endsWith('.selfcheck.mjs')) continue
    const src = stripComments(read(file))
    for (const re of HOSTS) {
      if (re.test(src)) offenders.push(`${file.slice(PACK.length + 1)} (${re})`)
    }
  }
  ok(offenders.length === 0, `Feishu/Lark service hosts must be gone:\n    ${offenders.join('\n    ')}`)
  const bridge = stripComments(read(join(REPO, 'apps', 'desktop', 'src', 'main', 'plugins', 'hostBridge.ts')))
  ok(/CHANNEL_ID_RE = \/\^\[a-z0-9\]\[a-z0-9_-\]\{0,31\}\$\//.test(bridge), 'the bridge accepts only a short channel id')
  ok(!/qq|telegram|wechat|feishu|lark/i.test(bridge.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'the bridge carries no per-brand code')
}

// ── (d) the retired session-id producer is gone ────────────────────────────

{
  ok(!existsSync(join(PACK, 'sessionmap-core.js')), 'sessionmap-core.js must stay deleted')
  // No host module may recreate a channel-scoped session id prefix.
  const offenders = walk(join(REPO, 'apps', 'desktop', 'src', 'main'), ['.ts', '.js']).filter((file) =>
    /plugin_sess_(?!bot_)/.test(stripComments(read(file))),
  )
  ok(offenders.length === 0, 'no host module may build an old per-channel session prefix')
}

// ── (e) channel ids are exclusive across packs ─────────────────────────────

{
  const { createHostBridge, disposePackBackend, getRegisteredChannelAdapter } = await import(
    pathToFileURL(join(REPO, 'apps', 'desktop', 'src', 'main', 'plugins', 'hostBridge.ts')).href
  )
  const a = createHostBridge('brand-a', null)
  const b = createHostBridge('brand-b', null)
  a.registerChannel({ id: 'qq', promptAppendix: 'A' })
  ok(getRegisteredChannelAdapter('qq')?.promptAppendix === 'A', 'the bridge resolves a registered channel')
  let threw = false
  try {
    b.registerChannel({ id: 'qq', promptAppendix: 'B' })
  } catch (error) {
    threw = /already registered by pack 'brand-a'/.test(String(error?.message ?? error))
  }
  ok(threw, 'a second pack cannot claim the same channel id')
  await disposePackBackend('brand-a')
  ok(getRegisteredChannelAdapter('qq') === undefined, 'disposing the pack drops its channel')
  await disposePackBackend('brand-b')
}

// Keep one disposable temp fixture to prove temp-dir handling stays healthy.
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-channel-catalog-'))
  try {
    ok(existsSync(dir), 'temp fixture directory exists')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`channelBrands: ${passed} passed, ${failed} failed`)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(failed === 0 ? 0 : 1)
