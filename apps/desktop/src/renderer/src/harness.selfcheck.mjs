#!/usr/bin/env node
/**
 * Why this gate exists: the renderer harness stubs `window.api` so the real
 * production components (ChatComposer/VaultPromptCard/SettingsProvider/SessionProvider)
 * mount in Electron without the main-process IPC graph. A missing bridge method throws
 * in a mount effect (e.g. VaultPromptCard's unconditional `window.api.onAgentLog`, or
 * SettingsProvider's `window.api.workspace.setLocale`), which unmounts the whole root
 * and makes every rendererClicksE2e scenario fail after `harness.boot` reports ready.
 *
 * Run (repo root):
 *   node apps/desktop/src/renderer/src/harness.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const harnessSrc = read('harness.tsx')
const vaultSrc = read('chat/VaultPromptCard.tsx')
const settingsSrc = read('state/SettingsContext.tsx')
const composerSrc = read('chat/ChatComposer.tsx')
const seatMenuSrc = read('chat/ComposerSeatMenu.tsx')
const sessionSrc = read('state/SessionContext.tsx')
const messageListSrc = read('chat/MessageList.tsx')

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
function has(src, regexp, label) {
  assert.ok(regexp.test(src), label)
}

// Production mount effects that run inside the harness tree and must have a stub.
check('VaultPromptCard calls window.api.onAgentLog on mount and harness stubs it', () => {
  has(vaultSrc, /window\.api\.onAgentLog\(/, 'VaultPromptCard no longer calls window.api.onAgentLog on mount')
  has(harnessSrc, /onAgentLog:\s*\(\)\s*=>\s*\(\)\s*=>\s*\{\}/, 'harness missing onAgentLog no-op unsubscribe stub')
})

check('SettingsProvider pushes workspace.setLocale on mount and harness stubs it', () => {
  has(settingsSrc, /window\.api\.workspace\s*\n?\s*\.setLocale\(/, 'SettingsProvider no longer pushes workspace.setLocale')
  has(harnessSrc, /workspace:\s*\{\s*setLocale:\s*async \(\) => \(\{ ok: true \}\)/, 'harness missing workspace.setLocale stub')
})

check('ChatComposer-model bridge still has its plugin composer, modelAuth and event stubs', () => {
  has(composerSrc, /window\.api\.onPluginComposerSetDraft\(/, 'ChatComposer no longer registers plugin composer draft handler')
  has(harnessSrc, /onPluginComposerSetDraft:\s*\(\) => \(\) => \{\}/, 'harness missing onPluginComposerSetDraft stub')
  has(harnessSrc, /onPluginComposerPushAttachment:\s*\(\) => \(\) => \{\}/, 'harness missing onPluginComposerPushAttachment stub')
  has(harnessSrc, /modelAuthListModels:/, 'harness missing modelAuthListModels stub')
  has(harnessSrc, /modelAuthListCustomModels:/, 'harness missing modelAuthListCustomModels stub')
  has(harnessSrc, /modelAuthStatus:/, 'harness missing modelAuthStatus stub')
  has(harnessSrc, /modelAuthListProviders:/, 'harness missing modelAuthListProviders stub')
  has(harnessSrc, /onModelAuthEvent:\s*\(\) => \(\) => \{\}/, 'harness missing onModelAuthEvent stub')
})

check('ComposerSeatMenu plugin-name lookup has a pluginsList stub', () => {
  has(seatMenuSrc, /window\.api\.pluginsList\(\)/, 'ComposerSeatMenu no longer calls window.api.pluginsList()')
  has(harnessSrc, /pluginsList:\s*async \(\) => \(\{ ok: true, value: \[\] \}\)/, 'harness missing pluginsList stub')
})

check('SessionProvider/MessageList artifact and transcript bridge calls have stubs', () => {
  has(sessionSrc, /window\.api\.artifactList\(/, 'SessionProvider no longer calls window.api.artifactList')
  has(messageListSrc, /window\.api\.artifactList\(/, 'MessageList no longer calls window.api.artifactList')
  has(harnessSrc, /artifactList:\s*async \(\) => \(\{ ok: true, value: \[\] \}\)/, 'harness missing artifactList stub')
  has(harnessSrc, /sessionReconcile:\s*async \(\) => \(\{ ok: true, value: \{ missingIds: \[\] \} \}\)/, 'harness missing sessionReconcile stub')
  has(harnessSrc, /sessionListIndex:\s*async \(\) => \(\{ ok: true, value: \{ entries: \[\], deleted: \[\] \} \}\)/, 'harness missing sessionListIndex stub')
  has(harnessSrc, /sessionAppendUiEvent:\s*async \(\) => \(\{ ok: true \}\)/, 'harness missing sessionAppendUiEvent stub')
  has(harnessSrc, /sessionLoadTranscript:/, 'harness missing sessionLoadTranscript stub')
  has(harnessSrc, /sessionReadUiEvents:/, 'harness missing sessionReadUiEvents stub')
  has(harnessSrc, /sessionSetModelOverride:/, 'harness missing sessionSetModelOverride stub')
})

check('VaultPromptCard optional agentSubscribe and dock todoList have stubs', () => {
  has(harnessSrc, /agentSubscribe:\s*async \(\) => \(\{ ok: true, value: \{ status: 'idle', events: \[\] \} \}\)/, 'harness missing agentSubscribe stub')
  has(harnessSrc, /todoList:\s*async \(\) => \(\{ ok: true, tasks: \[\] \}\)/, 'harness missing todoList stub')
})

check('harness publishes __harnessReady only after the mount effects settle', () => {
  has(
    harnessSrc,
    /useEffect\(\(\) => \{\s*\n\s*;\(window as unknown as \{ __harnessReady\?: boolean \}\)\.__harnessReady = true\s*\n\s*\}, \[\]\)/,
    'harness must set __harnessReady inside a mount effect',
  )
  has(
    harnessSrc,
    /root\.render\(<Root \/>\)\s*$/,
    'root.render must be the last harness boot step',
  )
  has(
    harnessSrc,
    /function Root\(\): JSX\.Element \{[\s\S]*__harnessReady = true[\s\S]*?return \(/,
    'Root must publish readiness via effect rather than before the tree mounts',
  )
  assert.ok(
    !/root\.render\(<Root \/>\)\s*\n\s*;\(window as unknown as \{ __harnessReady/.test(harnessSrc),
    'harness must not set __harnessReady synchronously right after root.render',
  )
})

console.log(`PASS harness.selfcheck.mjs (${passed} checks)`)
