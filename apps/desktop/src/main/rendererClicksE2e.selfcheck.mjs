#!/usr/bin/env node
/**
 * Why this gate exists: rendererClicksE2e drives real DOM interactions against the
 * production ModelPicker/CsvEditor/ArtifactChatCard. It regressed when the model
 * dropdown stopped being an antd Select (selectors went stale), when media-card
 * geometry compared the stage against the card's border box instead of its content
 * box, and when the CSV edit relied on blurring an unfocused input instead of the
 * input's Enter key path. Keep the E2E source aligned with the production contracts.
 *
 * Run (repo root):
 *   node apps/desktop/src/main/rendererClicksE2e.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const e2e = readFileSync(join(here, 'rendererClicksE2e.ts'), 'utf8')
const picker = readFileSync(join(here, '../renderer/src/chat/ModelPicker.tsx'), 'utf8')

let passed = 0
function check(name, src, regexp, negative) {
  assert.ok(regexp.test(src), `${name}: expected guard to match`)
  const broken = typeof negative === 'function' ? negative(src) : src
  assert.notEqual(broken, src, `${name}: negative-control mutation was a no-op`)
  assert.ok(!regexp.test(broken), `${name}: negative control stayed green`)
  passed += 1
  console.log(`ok - ${name}`)
}

check(
  'ModelPicker still exposes the trigger/row/label selectors the E2E clicks',
  picker,
  /ft-model-picker-trigger[\s\S]*role="option"[\s\S]*ft-composer-option-label/,
  (s) => s.replace(/ft-model-picker-trigger/g, 'ft-stale-trigger'),
)
check(
  'composer E2E opens the real ModelPicker trigger and reads role=option rows',
  e2e,
  /ft-composer-model \.ft-model-picker-trigger[\s\S]*ft-composer-model-dropdown \[role="option"\][\s\S]*ft-composer-option-label/,
  (s) => s.replace(/ft-composer-model-dropdown \[role="option"\]/g, 'ft-composer-model-dropdown .ant-select-item-option'),
)
check(
  'composer E2E no longer uses the retired antd Select selectors',
  e2e,
  /^(?![\s\S]*\.ant-select-selector)(?![\s\S]*\.ant-select-item-option)[\s\S]*$/,
  (s) => `${s}\n// .ant-select-selector`,
)
check(
  'media geometry compares the stage content box net of card borders',
  e2e,
  /const expectStageW = expectBoxW - cardBorderX/,
  (s) => s.replace('const expectStageW = expectBoxW - cardBorderX', 'const expectStageW = expectBoxW'),
)
check(
  'PDF media expectation is contain-fitted inside the stage content box',
  e2e,
  /const fit = Math\.min\(expectStageW \/ srcW, expectStageH \/ srcH\)/,
  (s) => s.replace('expectStageW / srcW, expectStageH / srcH', 'expectBoxW / srcW, expectBoxH / srcH'),
)
check(
  'CSV edit commits through the cell input Enter key path, not a bare blur',
  e2e,
  /const inp = document\.querySelector\('#csv-pane \.ft-editor-sheet-input'\);[\s\S]*inp\.focus\(\);[\s\S]*key: 'Enter'/,
  (s) => s.replace(/key: 'Enter'/g, "key: 'Escape'"),
)

console.log(`PASS rendererClicksE2e.selfcheck.mjs (${passed} checks)`)
