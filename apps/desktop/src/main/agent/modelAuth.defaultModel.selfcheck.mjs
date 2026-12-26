#!/usr/bin/env node
/**
 * Selfcheck for default model status resolution in modelAuth.buildModelAuthStatus().
 *
 * Why this gate exists: after `modelAuth:setDefaultModel` writes settings.json,
 * the host status must expose the same provider/model pair with the right source.
 * Relying solely on resolveLlmConfig({ dataRoot }) (which intentionally ignores
 * settings.json) caused status to report empty defaults right after selection.
 *
 * run: node --import tsx apps/desktop/src/main/agent/modelAuth.defaultModel.selfcheck.mjs
 */
process.env['PI_OFFLINE'] = '1'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`PASS: ${name}`)
  } else {
    failed += 1
    console.error(`FAIL: ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-model-auth-default-'))
const savedEnv = {
  FATIAO_DATA_ROOT: process.env['FATIAO_DATA_ROOT'],
  PI_CODING_AGENT_DIR: process.env['PI_CODING_AGENT_DIR'],
  PI_OFFLINE: process.env['PI_OFFLINE'],
  FATIAO_LLM_PROVIDER: process.env['FATIAO_LLM_PROVIDER'],
  FATIAO_LLM_MODEL: process.env['FATIAO_LLM_MODEL'],
}
const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

process.env['FATIAO_DATA_ROOT'] = dataRoot
process.env['PI_CODING_AGENT_DIR'] = join(dataRoot, 'agent')
delete process.env['FATIAO_LLM_PROVIDER']
delete process.env['FATIAO_LLM_MODEL']

const { setSettingsDataRoot, setMainSettings } = await import('../settings/store.ts')
setSettingsDataRoot(dataRoot)
const modelAuth = await import('./modelAuth.ts')
modelAuth.setModelAuthDataRoot(dataRoot)

try {
  // 1. Clean state: nothing configured.
  {
    const status = await modelAuth.buildModelAuthStatus()
    check('clean state defaultProvider is empty', status.defaultProvider === '', status.defaultProvider)
    check('clean state defaultModel is empty', status.defaultModel === '', status.defaultModel)
    check('clean state defaultSource is default', status.defaultSource === 'default', status.defaultSource)
  }

  // 2. Settings default pair (what modelAuth:setDefaultModel writes).
  setMainSettings({ llmProvider: 'fatiaoai-oauth', llmModel: 'solar-mini-4-5' })
  {
    const status = await modelAuth.buildModelAuthStatus()
    check('settings provider returned', status.defaultProvider === 'fatiaoai-oauth', status.defaultProvider)
    check('settings model returned', status.defaultModel === 'solar-mini-4-5', status.defaultModel)
    check('settings source reported', status.defaultSource === 'settings', status.defaultSource)
  }

  // 3. Half-configured settings must not emit a partial pair.
  setMainSettings({ llmProvider: 'openai', llmModel: '' })
  {
    const status = await modelAuth.buildModelAuthStatus()
    check('half settings does not emit partial provider', status.defaultProvider === '', status.defaultProvider)
    check('half settings does not emit partial model', status.defaultModel === '', status.defaultModel)
    check('half settings source falls back to default', status.defaultSource === 'default', status.defaultSource)
  }

  // 4. Env lock (both vars) overrides settings.
  setMainSettings({ llmProvider: 'fatiaoai-oauth', llmModel: 'solar-mini-4-5' })
  process.env['FATIAO_LLM_PROVIDER'] = 'deepseek-oauth'
  process.env['FATIAO_LLM_MODEL'] = 'deepseek-v4'
  {
    const status = await modelAuth.buildModelAuthStatus()
    check('env provider overrides settings', status.defaultProvider === 'deepseek-oauth', status.defaultProvider)
    check('env model overrides settings', status.defaultModel === 'deepseek-v4', status.defaultModel)
    check('env source reported', status.defaultSource === 'env', status.defaultSource)
  }
  delete process.env['FATIAO_LLM_PROVIDER']
  delete process.env['FATIAO_LLM_MODEL']

  // 5. Clearing settings returns to the clean default source.
  setMainSettings({ llmProvider: '', llmModel: '' })
  {
    const status = await modelAuth.buildModelAuthStatus()
    check('cleared settings defaultProvider empty', status.defaultProvider === '', status.defaultProvider)
    check('cleared settings defaultModel empty', status.defaultModel === '', status.defaultModel)
    check('cleared settings defaultSource default', status.defaultSource === 'default', status.defaultSource)
  }
} finally {
  for (const [key, value] of Object.entries(savedEnv)) restoreEnv(key, value)
  try { rmSync(dataRoot, { recursive: true, force: true }) } catch {}
}

console.log(`\nmodelAuth.defaultModel.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
