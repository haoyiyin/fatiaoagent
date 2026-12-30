#!/usr/bin/env node
// Why: the host Bot Config 「渠道」 surface and the sidebar channel status badge
// were removed now that QQ / Telegram / WeChat ship as independent marketplace
// plugins. This gate pins the whole removal across renderer source and typings:
//   1. BotChannelsPanel.tsx does not exist
//   2. no 'channels' tab entry in the config model or BotConfigView
//   3. LeftSidebar has no api.channels polling or channel status badge
//   4. PluginsPanel forwards botId to PluginConfigPage
//   5. PluginConfigPage forwards owner={botId ? { botId } : undefined} to the
//      plugin.config slot and SlotOutlet spreads owner onto the component
//   6. env.d.ts has no legacy channels host IPC block or channel view types
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/botChannelsUi.selfcheck.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(HERE, '..')
const read = (...parts) => readFileSync(join(RENDERER, ...parts), 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const configSrc = read('bots', 'BotConfigView.tsx')
const modelSrc = read('bots', 'botConfigModel.ts')
const sidebarSrc = read('layout', 'LeftSidebar.tsx')
const pluginsPanelSrc = read('plugins', 'PluginsPanel.tsx')
const pluginConfigSrc = read('plugins', 'PluginConfigPage.tsx')
const envSrc = read('env.d.ts')
const slotRendererSrc = read('slots', 'createSlotRenderer.tsx')

check('1 BotChannelsPanel.tsx is deleted', () => {
  assert.equal(existsSync(join(HERE, 'BotChannelsPanel.tsx')), false, 'BotChannelsPanel.tsx is back')
})

check("2 Bot Config model and view register no 'channels' tab", () => {
  assert.doesNotMatch(modelSrc, /'channels'/, "botConfigModel still references 'channels'")
  assert.doesNotMatch(configSrc, /BotChannelsPanel/, 'BotConfigView still imports/mounts BotChannelsPanel')
  assert.doesNotMatch(configSrc, /tab === 'channels'/, "BotConfigView still renders the 'channels' branch")
  // positive side: the Plugins tab keeps forwarding botId to PluginsPanel
  assert.match(configSrc, /<PluginsPanel\s+botId=\{botId\}\s+onCreate=\{onCreatePlugin\}\s*\/>/)
})

check('3 LeftSidebar drops channel badge state, polling and subscription', () => {
  assert.doesNotMatch(sidebarSrc, /api\.channels/, 'LeftSidebar still calls window.api.channels')
  assert.doesNotMatch(sidebarSrc, /channelBadge/, 'channelBadge state/render still present')
  assert.doesNotMatch(sidebarSrc, /statusForBot/, 'statusForBot polling still present')
  assert.doesNotMatch(sidebarSrc, /ft-sidebar-channel-dot/, 'channel status dot class still present')
  assert.doesNotMatch(sidebarSrc, /WechatOutlined|QqOutlined|SendOutlined|MessageOutlined/, 'channel icon imports remain')
  assert.doesNotMatch(sidebarSrc, /nav\.botNoChannel/, 'sidebar still paints the no-channel badge copy')
  // positive side: the rest of the sidebar survived
  assert.match(sidebarSrc, /ft-sidebar-brand/)
  assert.match(sidebarSrc, /groupByProject/)
  assert.match(sidebarSrc, /ft-sidebar-nav/)
})

check('4 PluginsPanel forwards botId into PluginConfigPage', () => {
  assert.match(
    pluginsPanelSrc,
    /<PluginConfigPage\s+pluginId=\{selectedId\}\s+botId=\{botId\}\s+onBack=\{\(\)\s*=>\s*setSelectedId\(null\)\}\s*\/>/,
  )
})

check('5 PluginConfigPage forwards botId as plugin.config slot owner', () => {
  assert.match(pluginConfigSrc, /botId\?: string/, 'optional botId prop missing')
  assert.match(
    pluginConfigSrc,
    /<HostSlotOutlet[\s\S]{0,180}?name="plugin\.config"[\s\S]{0,180}?owner=\{botId \? \{ botId \} : undefined\}[\s\S]{0,120}?opts=\{\{ filterId: detail\.slug \}\}/,
  )
  // `owner` is spread verbatim onto the rendered slot component.
  assert.match(slotRendererSrc, /\.\.\.owner,/)
  assert.match(slotRendererSrc, /createElement\(Cmp,\s*\{/)
})

check('6 env.d.ts has no legacy channels host IPC block or channel view types', () => {
  assert.doesNotMatch(envSrc, /\bchannels\s*:\s*\{/, 'Window.api.channels block still present')
  for (const typeName of [
    'ChannelStatusView',
    'ChannelAccountView',
    'ChannelCatalogRow',
    'ChannelBindingRow',
    'ChannelsStatusSnapshot',
    'ChannelBotStatus',
    'ChannelChangedEvent',
    'ChannelOnboardingView',
  ]) {
    assert.equal(envSrc.includes(typeName), false, `${typeName} still declared in env.d.ts`)
  }
  // positive side: sibling host API groups survived
  assert.match(envSrc, /bots:\s*\{/)
  assert.match(envSrc, /a2a:\s*\{/)
})

console.log(`\nbots/botChannelsUi.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
