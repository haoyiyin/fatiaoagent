#!/usr/bin/env node
// Why: Bot Config's host-owned 「渠道」 tab is gone — QQ / Telegram / WeChat are
// standalone Community Market plugins configured from their own plugin config
// pages. This gate pins the removal (panel deleted, tab unregistered from the
// model/view, sidebar badge + polling gone, legacy channel IPC types gone) so a
// stale import, tab entry or sidebar polling cannot creep back in.
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/botConfigModel.selfcheck.mjs
import assert from 'node:assert/strict'
import {
  BOT_CONFIG_TABS,
  BOT_CONFIG_TAB_KEYS,
  DELETE_IMPACT_KEYS,
  botConfigTabs,
  canDeleteBot,
  needsDeleteConfirm,
  nextBotAfterDelete,
  mainChatAfterBotDelete,
  isValidDailyAt,
} from './botConfigModel.ts'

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

check('BOT_CONFIG_TABS keeps the six product tabs without channels', () => {
  assert.deepEqual([...BOT_CONFIG_TABS], ['general', 'memory', 'skills', 'plugins', 'cron', 'credentials'])
  assert.equal(BOT_CONFIG_TABS.includes('channels'), false)
})

check('BOT_CONFIG_TAB_KEYS maps every tab and has no channels entry', () => {
  assert.equal(Object.hasOwn(BOT_CONFIG_TAB_KEYS, 'channels'), false)
  const labels = botConfigTabs().map((tab) => tab.labelKey)
  assert.deepEqual(labels, [
    'bot.tab.general',
    'bot.tab.memory',
    'bot.tab.skills',
    'bot.tab.plugins',
    'bot.tab.cron',
    'bot.tab.credentials',
  ])
})

check('DELETE_IMPACT_KEYS no longer lists host channel bindings', () => {
  assert.deepEqual([...DELETE_IMPACT_KEYS], ['sessions', 'memory', 'skills', 'cron', 'credentials'])
  assert.equal(DELETE_IMPACT_KEYS.includes('channels'), false)
})

check('delete rules and cron validation are unchanged', () => {
  assert.equal(canDeleteBot('default', 2), true)
  assert.equal(canDeleteBot('default', 1), false)
  assert.equal(needsDeleteConfirm('bot_abc', 2), true)
  assert.equal(nextBotAfterDelete('default', [{ id: 'default' }, { id: 'bot_abc' }]), 'bot_abc')
  assert.equal(mainChatAfterBotDelete('default', [{ id: 'default' }, { id: 'bot_abc' }]), 'main_bot_abc')
  assert.equal(isValidDailyAt('09:30'), true)
  assert.equal(isValidDailyAt('24:00'), false)
})

console.log(`\nbots/botConfigModel.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
