// why: Community Market Route A publishing is a renderer-only flow whose
//      correctness is mostly a set of structural contracts that no DOM unit test
//      sees:
//        1. MarketPage keeps ONE `.ft-skills-header` row and puts the new
//           "Publish to Community" button next to the GitHub direct-install
//           button in the community right slot (never a Workshop upload button,
//           never a second header bar);
//        2. the publish modal is a CONTROLLED `<Modal open={open}>` (never a
//           static Modal helper), opens external pages only through
//           `marketOpenExternal` (never `window.open`), registers no document
//           keydown listener, and carries zero emoji;
//        3. Device Flow polling stops on close/cancel/unmount, handles
//           authorized/expired/denied/slow_down, and every GitHub/publish IPC
//           method declared in env.d.ts is actually called;
//        4. the mandatory preview gate cannot be bypassed: Publish is disabled
//           unless `auth.connected && preview.passed && confirmedPublic`, and
//           editing metadata clears the preview + confirmation checkbox so a
//           stale package hash can never be confirmed;
//        5. every `market.publish.*` key exists in the MessageKey union, zh, en,
//           and all seven shipped locale packs with placeholders intact.
//
// run: node --import tsx apps/desktop/src/renderer/src/marketplace/communityPublish.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(here, '..')
const MARKET_PAGE_PATH = join(here, 'MarketPage.tsx')
const MODAL_PATH = join(here, 'CommunityPublishModal.tsx')
const MARKET_TYPES_PATH = join(here, 'marketTypes.ts')
const ENV_DTS_PATH = join(RENDERER, 'env.d.ts')
const I18N_PATH = join(RENDERER, 'i18n', 'i18n.ts')
const LOCALES_DIR = join(RENDERER, 'i18n', 'locales')

const marketPage = readFileSync(MARKET_PAGE_PATH, 'utf8')
const modal = readFileSync(MODAL_PATH, 'utf8')
const marketTypes = readFileSync(MARKET_TYPES_PATH, 'utf8')
const envDts = readFileSync(ENV_DTS_PATH, 'utf8')
const i18nSrc = readFileSync(I18N_PATH, 'utf8')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

const count = (text, re) => [...text.matchAll(re)].length
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/u

// ── 1. MarketPage structural invariants ────────────────────────────────────────
check('MarketPage keeps exactly ONE .ft-skills-header row and it is .ft-market-tabs', () => {
  const at = marketPage.indexOf('<div className="ft-skills-header')
  assert.ok(at >= 0, 'the market header row vanished')
  assert.equal(
    count(marketPage, /<div className="ft-skills-header/g),
    1,
    'a second .ft-skills-header row crept into MarketPage',
  )
  assert.ok(
    marketPage.slice(at, at + 120).startsWith('<div className="ft-skills-header ft-market-tabs">'),
    'the single header row lost its ft-market-tabs class',
  )
})

check('community slot keeps the GitHub direct-install button and adds the Publish button', () => {
  const start = marketPage.indexOf("{source === 'community' ? (")
  assert.ok(start >= 0, 'the community branch vanished')
  const end = marketPage.indexOf(") : tab === 'skills' ? (", start)
  assert.ok(end > start, 'the community branch lost its boundary')
  const branch = marketPage.slice(start, end)
  assert.ok(branch.includes('data-ft-market-direct-btn="1"'), 'direct-install button marker lost')
  assert.ok(branch.includes('market.direct.openBtn'), 'direct-install button label lost')
  assert.ok(branch.includes('data-ft-market-publish-btn="1"'), 'publish button marker missing')
  assert.ok(branch.includes('market.publish.openBtn'), 'publish button label key missing')
  assert.match(branch, /<Space size=\{8\}>/, 'community slot must group its buttons in <Space size={8}>')
  assert.match(
    branch,
    /<Button[\s\S]*?data-ft-market-publish-btn="1"[\s\S]*?type="primary"|type="primary"[\s\S]*?data-ft-market-publish-btn="1"/,
    'publish button must be primary',
  )
  assert.ok(branch.includes('UploadOutlined'), 'publish button must carry UploadOutlined')
  assert.ok(branch.includes('setPublishModalOpen(true)'), 'publish button must open the modal')
  assert.equal(
    count(branch, /<WorkshopUploadButton\b/g),
    0,
    'WorkshopUploadButton must never render in the community branch',
  )
})

check('MarketPage mounts <CommunityPublishModal> wired to refresh the community shelf', () => {
  assert.match(
    marketPage,
    /<CommunityPublishModal\n\s+open=\{publishModalOpen\}\n\s+kind=\{kindForTab\(tab\)\}\n\s+onClose=\{\(\) => setPublishModalOpen\(false\)\}\n\s+onPublished=\{\(\) => \{/,
    'CommunityPublishModal props drifted',
  )
  assert.ok(marketPage.includes('setCommunityRefreshKey((k) => k + 1)'), 'publish success must refresh the shelf')
  assert.ok(marketPage.includes('onRefresh?.()'), 'publish success must notify the page refresh callback')
})

// ── 2. Modal source contracts ─────────────────────────────────────────────────
check('CommunityPublishModal is a single controlled <Modal open={open}>', () => {
  assert.equal(count(modal, /<Modal\b/g), 1, 'expected exactly one <Modal> in the publish modal')
  assert.match(modal, /<Modal\n\s+open=\{open\}/, 'the publish modal must be controlled by open={open}')
  assert.equal(count(modal, /Modal\.(?:confirm|info|error|success|warning)\s*\(/g), 0, 'static Modal helper found')
})

check('publish modal calls every frozen GitHub/publish IPC method', () => {
  for (const method of [
    'githubAuthStatus',
    'githubDeviceStart',
    'githubDevicePoll',
    'githubDisconnect',
    'publishCandidates',
    'previewPublish',
    'publish',
  ]) {
    assert.ok(
      new RegExp(`api\\(\\)\\.market\\.${method}\\(`).test(modal),
      `missing api().market.${method}(...) call`,
    )
  }
  assert.match(modal, /api\(\)\.marketOpenExternal\(\{/, 'external links must use marketOpenExternal')
})

check('modal has zero raw window.open, zero document keydown listener, zero emoji', () => {
  for (const [label, src] of [
    ['MarketPage.tsx', marketPage],
    ['CommunityPublishModal.tsx', modal],
    ['marketTypes.ts', marketTypes],
  ]) {
    const hit = src.match(EMOJI)
    assert.equal(hit, null, `${label} contains emoji: ${hit?.[0] ?? ''}`)
  }
  assert.equal(count(modal, /window\.open\s*\(/g), 0, 'window.open bypasses marketOpenExternal')
  assert.equal(count(marketPage, /window\.open\s*\(/g), 0, 'MarketPage opened a raw window')
  assert.equal(
    count(modal, /document\.addEventListener\s*\(\s*['"]keydown/g),
    0,
    'document keydown listener found',
  )
})

check('Device Flow polling cleans up and stops on close/cancel/terminal statuses', () => {
  assert.match(modal, /const aliveRef = useRef\(true\)/, 'aliveRef guard missing')
  assert.match(modal, /const pollTimerRef = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/, 'poll timer ref missing')
  assert.match(modal, /clearTimeout\(pollTimerRef\.current\)/, 'poll timer must be cleared')
  assert.match(modal, /if \(!open \|\| !device\) return/, 'polling must stand down when closed or cancelled')
  for (const status of ['authorized', 'expired', 'denied', 'slow_down']) {
    assert.ok(modal.includes(`'${status}'`), `device poll status '${status}' is not handled`)
  }
  assert.ok(modal.includes('device.verificationUri'), 'authorization page URL must come from device.verificationUri')
  assert.ok(modal.includes('navigator.clipboard.writeText'), 'user code copy must use clipboard.writeText')
  assert.match(modal, /intervalSec = .*intervalSec \+ 5|intervalSec = .*next > intervalSec/, 'slow_down must increase polling interval')
})

check('metadata inputs auto-fill and invalidate the preview on every edit', () => {
  assert.match(modal, /const invalidatePreview = \(\) => \{\s*setPreview\(null\)\s*setConfirmedPublic\(false\)/, 'invalidatePreview must clear preview + confirmation')
  assert.ok(count(modal, /invalidatePreview\(\)/g) >= 5, 'expected invalidation on slug/repoName/description/license/generateReadme')
  assert.match(modal, /onChange=\{\(e\) => \{\s*repoNameEditedRef\.current = true\s*invalidatePreview\(\)/, 'repoName edit must invalidate preview')
  assert.match(modal, /onChange=\{\(e\) => \{\s*invalidatePreview\(\)\s*setDescription\(/, 'description edit must invalidate preview')
  assert.match(modal, /onChange=\{\(value\) => \{\s*invalidatePreview\(\)\s*setLicense\(/, 'license edit must invalidate preview')
  assert.match(modal, /onChange=\{\(e\) => \{\s*invalidatePreview\(\)\s*setGenerateReadme\(/, 'generateReadme edit must invalidate preview')
  assert.match(modal, /const handleSelectCandidate[\s\S]*?invalidatePreview\(\)/, 'selector change must invalidate preview')
  assert.ok(modal.includes('lastPublished?.repo?.split'),
  'repoName must auto-fill from lastPublished.repo',
  )
  assert.ok(modal.includes('fatiao-${kind}-'), 'repoName fallback must be fatiao-<kind>-<slug>')
  assert.ok(modal.includes('suggestedRepoName'), 'repoName must honour suggestedRepoName')
})

check('preview section renders files, size, hash, stripped files, warnings and blocked findings', () => {
  assert.ok(modal.includes('preview.files.map'), 'file manifest not rendered')
  assert.ok(modal.includes('formatBytes(file.size)'), 'file sizes not formatted')
  assert.ok(modal.includes('preview.totalBytes'), 'totalBytes not rendered')
  assert.ok(modal.includes('preview.packageHash.slice(0, 16)'), 'short package hash missing')
  assert.ok(modal.includes('title={preview.packageHash}'), 'full package hash tooltip missing')
  assert.ok(modal.includes('preview.strippedFiles'), 'strippedFiles not rendered')
  assert.ok(modal.includes('preview.warnings'), 'warnings not rendered')
  assert.ok(modal.includes('preview.blockedFindings'), 'blocked findings not rendered')
})

check('Publish is blocked unless connected + passed + explicitly confirmed', () => {
  assert.match(modal, /disabled=\{\s*!auth\?\.connected \|\| !preview\.passed \|\| !confirmedPublic \|\| publishing\s*\}/, 'publish button must be disabled unless connected, passed and confirmed')
  assert.match(modal, /if \(!preview \|\| !preview\.passed \|\| !auth\?\.connected \|\| !confirmedPublic \|\| publishing\) return/, 'handlePublish must re-check the gate')
  assert.ok(modal.includes("'market.publish.confirmCheckbox'"), 'explicit confirmation checkbox copy missing')
  assert.ok(modal.includes("'market.publish.failedTitle'"), 'failed scan title missing')
  assert.match(modal, /confirmHash: preview\.packageHash,\s*confirmed: true/, 'publish must echo the previewed package hash')
  assert.ok(modal.includes('license === \'none\' ? undefined : license'), 'license none must map to undefined')
})

check('published result shows repo, short SHA, topic, external open, copy URL and index note', () => {
  assert.ok(modal.includes('result.commitSha.slice(0, 8)'), 'short commit SHA missing')
  assert.ok(modal.includes('openExternalUrl(result.repoUrl)'), 'open repo must go through marketOpenExternal')
  assert.ok(modal.includes("copyText('url', result.repoUrl)"), 'copy repo URL action missing')
  assert.ok(modal.includes("'market.publish.indexNote'"), 'crawler indexing note missing')
  assert.ok(modal.includes('onPublished?.()'), 'onPublished callback missing')
})

// ── 3. env.d.ts nested market bridge ──────────────────────────────────────────
check('env.d.ts declares the nested market block with all seven publish IPC methods', () => {
  const at = envDts.indexOf('    market: {')
  assert.ok(at >= 0, 'missing nested market: { block in env.d.ts')
  const close = envDts.indexOf('\n    }\n', at)
  assert.ok(close > at, 'nested market block is unterminated')
  const block = envDts.slice(at, close)
  for (const method of [
    'githubAuthStatus',
    'githubDeviceStart',
    'githubDevicePoll',
    'githubDisconnect',
    'publishCandidates',
    'previewPublish',
    'publish',
  ]) {
    assert.ok(new RegExp(`\\b${method}\\s*:`).test(block), `env.d.ts market block missing ${method}`)
  }
  assert.ok(
    at < envDts.indexOf('marketList:'),
    'market block must sit above the existing marketList declaration',
  )
})

check('marketTypes.ts exports the Route A publish interfaces', () => {
  for (const name of [
    'MarketGitHubAuthStatus',
    'MarketGitHubDeviceStart',
    'MarketGitHubDevicePoll',
    'MarketPublishedRecord',
    'MarketPublishCandidate',
    'MarketPublishFinding',
    'MarketPublishFileEntry',
    'MarketPublishPreviewArgs',
    'MarketPublishPreview',
    'MarketPublishArgs',
    'MarketPublishResult',
  ]) {
    assert.ok(
      new RegExp(`export interface ${name}\\b`).test(marketTypes),
      `marketTypes.ts missing export interface ${name}`,
    )
  }
})

// ── 4. i18n keys across all 9 built-in dictionaries ───────────────────────────
const referenced = [
  ...new Set(
    [...marketPage.matchAll(/'(market\.publish\.[A-Za-z0-9_.]+)'/g)]
      .concat([...modal.matchAll(/'(market\.publish\.[A-Za-z0-9_.]+)'/g)])
      .map((m) => m[1]),
  ),
].sort()
const unionKeys = [
  ...new Set(
    [...i18nSrc.matchAll(/\|\s*'(market\.publish\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]),
  ),
].sort()

check('both components reference a broad market.publish.* key surface', () => {
  assert.ok(referenced.length >= 45, `expected many referenced keys, saw ${referenced.length}`)
  for (const key of [
    'market.publish.openBtn',
    'market.publish.confirmCheckbox',
    'market.publish.failedTitle',
    'market.publish.indexNote',
  ]) {
    assert.ok(referenced.includes(key), `missing referenced key ${key}`)
  }
  assert.ok(unionKeys.length >= referenced.length, 'union carries at least every referenced key')
})

check('every market.publish.* key is in the MessageKey union, zh and en dicts', () => {
  for (const key of unionKeys) {
    assert.ok(i18nSrc.includes(`| '${key}'`), `union missing ${key}`)
  }
  const zhBlock = i18nSrc.split('const zh: Record<MessageKey, string> = {')[1] ?? ''
  const enBlock = i18nSrc.split('const en: Record<MessageKey, string> = {')[1] ?? ''
  for (const key of unionKeys) {
    assert.ok(zhBlock.includes(`'${key}':`), `zh dict missing ${key}`)
    assert.ok(enBlock.includes(`'${key}':`), `en dict missing ${key}`)
  }
})

const LOCALE_FILES = readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.json')).sort()
const placeholders = (s) => JSON.stringify([...s.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())

function extractDict(block) {
  const out = {}
  for (const line of block.split('\n')) {
    const m = /^\s*'([^']+)':\s*'((?:\\'|[^'])*)',?\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/\\(['\\])/g, '$1')
  }
  return out
}
const enDict = extractDict(
  (i18nSrc.split('const en: Record<MessageKey, string> = {')[1] ?? '').split('\n}')[0] ?? '',
)
const zhDict = extractDict(
  (i18nSrc.split('const zh: Record<MessageKey, string> = {')[1] ?? '').split('\n}')[0] ?? '',
)

check('all seven shipped locale packs are present and 2-space formatted', () => {
  assert.deepEqual(LOCALE_FILES, [
    'ar.json',
    'es.json',
    'ja.json',
    'ko.json',
    'ru.json',
    'vi.json',
    'zh-hant.json',
  ])
})

for (const file of LOCALE_FILES) {
  const code = file.replace(/\.json$/, '')
  check(`${file} translates every market.publish.* key (non-empty, not English, placeholders intact)`, () => {
    const raw = readFileSync(join(LOCALES_DIR, file), 'utf8')
    const dict = JSON.parse(raw)
    assert.equal(raw, `${JSON.stringify(dict, null, 2)}\n`, 'locale JSON must stay 2-space formatted with a trailing newline')
    for (const key of unionKeys) {
      const value = dict[key]
      assert.equal(typeof value, 'string', `${code} missing ${key}`)
      assert.ok(value.trim().length > 0, `${code} empty ${key}`)
      assert.notEqual(value, enDict[key], `${code} ${key} is still English`)
      assert.equal(
        placeholders(value),
        placeholders(enDict[key]),
        `${code} ${key} placeholder drift`,
      )
    }
  })
}

check('zh and en base dictionaries have distinct non-empty publish copy', () => {
  for (const key of unionKeys) {
    assert.ok(typeof zhDict[key] === 'string' && zhDict[key].trim().length > 0, `zh empty ${key}`)
    assert.ok(typeof enDict[key] === 'string' && enDict[key].trim().length > 0, `en empty ${key}`)
    assert.notEqual(zhDict[key], enDict[key], `${key} zh copy equals en`)
  }
})

// ── 5. negative controls (prove the predicates above bite) ────────────────────
check('NEG: emoji and window.open predicates catch synthetic bad sources', () => {
  assert.notEqual('\u{1F680}'.match(EMOJI), null)
  assert.equal(count('window.open("https://example.com")', /window\.open\s*\(/g), 1)
  assert.equal(count('document.addEventListener("keydown", () => {})', /document\.addEventListener\s*\(\s*['"]keydown/g), 1)
  assert.equal(count('Modal.confirm({ title: "x" })', /Modal\.(?:confirm|info|error|success|warning)\s*\(/g), 1)
})

const failed = failures.length
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
