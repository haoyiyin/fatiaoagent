#!/usr/bin/env node
/**
 * e2eBundleWiring selfcheck — regression for the Windows E2E QA rejection:
 * registerFamilyToolsForTest() required the retired bundled `windows` pack,
 * so Electron bundles with the current real bundle (computer-use present,
 * windows/web absent) crashed before asserting anything.
 *
 * Runs against the REAL apps/desktop/resources/plugins bundle (seeded into a
 * temp dataRoot), no Electron/network/credentials.
 *
 * Run: node --import tsx apps/desktop/src/main/tools/e2eBundleWiring.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()
const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(here, '../../..') // apps/desktop

const { findPluginSeedRoot } = await import('../seedPlugins.ts')
const { registerE2eHostTools, prepareE2ePluginBundle } = await import('../../../e2e/e2eToolWiring.ts')
const { listTools } = await import('./registry.ts')
const { listEnabledPluginToolDefs, activePackBackends } = await import('../pluginRuntime.ts')

let passed = 0
function check(name, cond) {
  assert.ok(cond, name)
  passed++
  console.log(`ok - ${name}`)
}

const bundleRoot = findPluginSeedRoot()
check('real bundle root resolves', typeof bundleRoot === 'string' && existsSync(join(bundleRoot, 'computer-use', 'plugin.json')))
check('real bundle has computer-use tools/backend', existsSync(join(bundleRoot, 'computer-use', 'tools.json')) && existsSync(join(bundleRoot, 'computer-use', 'backend.js')))
check('real bundle no longer ships windows/web owner packs', !existsSync(join(bundleRoot, 'windows', 'plugin.json')) && !existsSync(join(bundleRoot, 'web', 'plugin.json')))

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-e2e-bundle-'))
try {
  process.env.FATIAO_DATA_ROOT = dataRoot
  registerE2eHostTools()
  const hostNames = listTools().map((t) => t.name)
  for (const expected of ['browser.open', 'browser.getState', 'file.search', 'file.grep', 'desktop.use', 'skill.list', 'plugin.list', 'artifact.import', 'process.kill']) {
    check(`host registry includes ${expected}`, hostNames.includes(expected))
  }
  check('host registry does not expose retired windows/web stub families', !hostNames.some((n) => /^(mouse|key|vision|window|web)\./.test(n)))

  // This previously threw "cannot locate bundled plugin packs" on the current bundle.
  await prepareE2ePluginBundle(dataRoot)

  const seeded = readdirSync(join(dataRoot, 'agent', 'plugins'))
  check('seed installed the real bundled packs', seeded.includes('computer-use') && seeded.includes('agent-phone') && seeded.includes('voice-input'))
  check('seed did not install retired/workshop-only packs', !seeded.includes('windows') && !seeded.includes('web') && !seeded.includes('knowledge'))
  const instanceNames = listEnabledPluginToolDefs(dataRoot).map((d) => d.name)
  check('real bundled computer-use tool is exposed', instanceNames.includes('plugin.computer-use.use'))
  check('real bundled agent-phone tools are exposed', instanceNames.includes('plugin.agent-phone.sms') && instanceNames.includes('plugin.agent-phone.numbers'))
  check('bundled pack backends actually loaded', activePackBackends.has('computer-use') && activePackBackends.has('agent-phone'))
  check('family sync added no retired windows/web tools', !listTools().some((t) => /^(mouse|key|vision|window|web)\./.test(t.name)))

  // The Windows E2E harnesses share the current-bundle wiring, including the
  // VC++ runtime PATH prepend that main/index.ts performs at boot — without it
  // fff_c.dll fails with os error 126 on a clean Windows box and file.search /
  // file.grep break in toolsE2e and pluginStressE2e.
  {
    const wiringSrc = readFileSync(join(desktopRoot, 'e2e', 'e2eToolWiring.ts'), 'utf8')
    check(
      'e2eToolWiring installs the staged VC++ runtime before registering tools',
      /installVcRuntimePath\s*\(/.test(wiringSrc) && /vcRuntimeDirs\s*\(/.test(wiringSrc) && /from '\.\.\/src\/main\/tools\/vcRuntime'/.test(wiringSrc),
    )
    const callIdx = wiringSrc.search(/installVcRuntimePath\s*\(/)
    const skillIdx = wiringSrc.search(/registerSkillTools\s*\(/)
    check('VC++ runtime install runs before tool registration', callIdx >= 0 && skillIdx > callIdx)
  }

  // The three Windows E2E entries use the shared current-bundle wiring, not the
  // retired windows-pack lookup/core-stub path.
  for (const entry of ['agentFaceE2e.ts', 'pluginStressE2e.ts', 'toolsE2e.ts']) {
    const src = readFileSync(join(desktopRoot, 'e2e', entry), 'utf8')
    check(`${entry} uses current-bundle wiring`, src.includes("from './e2eToolWiring'") && /prepareE2ePluginBundle|registerE2eHostTools/.test(src))
    check(`${entry} no longer calls the retired core-stub wiring`, !src.includes('registerCoreTools'))
  }
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
  delete process.env.FATIAO_DATA_ROOT
}
console.log(`PASS e2eBundleWiring.selfcheck.mjs (${passed} checks)`)
