#!/usr/bin/env node
// Why: a Bot's Plugins tab opens a plugin config page inside that bot's context,
// while global Plugins management opens the same page with no bot. Channel
// plugins (QQ / Telegram / WeChat) read the owning bot from the `plugin.config`
// slot props, so PluginsPanel → PluginConfigPage → HostSlotOutlet must forward
// `botId` as the slot owner when present and omit it (undefined) otherwise.
// Without this wiring the plugin cannot tell which bot's config it is editing
// and must fall back to a bot selector even when opened from a Bot.
//
// Run: node --import tsx apps/desktop/src/renderer/src/plugins/pluginConfigBotId.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

const pluginsPanelSrc = read('plugins', 'PluginsPanel.tsx')
const pluginConfigSrc = read('plugins', 'PluginConfigPage.tsx')
const slotRendererSrc = read('slots', 'createSlotRenderer.tsx')
const botConfigViewSrc = read('bots', 'BotConfigView.tsx')

check('BotConfigView Plugins tab passes botId to PluginsPanel', () => {
  assert.match(botConfigViewSrc, /<PluginsPanel\s+botId=\{botId\}\s+onCreate=\{onCreatePlugin\}\s*\/>/)
})

check('PluginsPanel passes botId={botId} to PluginConfigPage', () => {
  assert.match(
    pluginsPanelSrc,
    /return <PluginConfigPage pluginId=\{selectedId\} botId=\{botId\} onBack=\{\(\) => setSelectedId\(null\)\} \/>/,
  )
})

check('PluginConfigPage accepts optional botId (global Plugins management omits it)', () => {
  assert.match(pluginConfigSrc, /botId,/)
  assert.match(pluginConfigSrc, /botId\?: string/)
  // Global callers render the page without botId; the prop must stay optional.
  assert.doesNotMatch(pluginConfigSrc, /botId: string,\s*\n\s*onBack/)
})

check('plugin.config slot receives owner={botId ? { botId } : undefined}', () => {
  assert.match(
    pluginConfigSrc,
    /<HostSlotOutlet[\s\S]{0,200}?name="plugin\.config"[\s\S]{0,200}?owner=\{botId \? \{ botId \} : undefined\}[\s\S]{0,160}?opts=\{\{ filterId: detail\.slug \}\}/,
  )
  // Opening from global Plugins management leaves botId undefined → owner undefined.
  assert.doesNotMatch(
    pluginConfigSrc,
    /<HostSlotOutlet[\s\S]{0,200}?name="plugin\.config"[\s\S]{0,200}?owner=\{\{ botId \}\}/,
    'owner must be undefined (not { botId: undefined }) when no bot is active',
  )
})

check('SlotOutlet spreads owner onto the registered slot component', () => {
  assert.match(slotRendererSrc, /const \{ core, name, owner = \{\}, opts \} = props/)
  assert.match(slotRendererSrc, /\.\.\.owner,/)
})

check('PluginConfigPage keeps pluginsGet/pluginsSetConfig IPC calls unchanged', () => {
  // botId is forwarded to the plugin.config slot occupant, not injected into
  // the host config IPC payloads (they accept only pluginId / config today).
  assert.match(pluginConfigSrc, /api\(\)\.pluginsGet\(\{ pluginId \}\)/)
  assert.match(pluginConfigSrc, /api\(\)\.pluginsSetConfig\(\{ pluginId, config: values \}\)/)
  assert.doesNotMatch(pluginConfigSrc, /pluginsGet\(\{ pluginId,\s*botId/)
  assert.doesNotMatch(pluginConfigSrc, /pluginsSetConfig\(\{[^}]*botId/)
})

console.log(`\nplugins/pluginConfigBotId.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
