// why: Community Market Route A publishing is a renderer-only flow whose
//      correctness is mostly a set of structural contracts that no DOM unit test
//      sees:
//        1. MarketPage keeps ONE `.ft-skills-header` row and puts the new
//           "Publish to Community" button next to the GitHub direct-install
//           button in the community right slot (never a Workshop upload button,
//           never a second header bar), and passes the active Bot id down so the
//           publish modal defaults to that bot's GitHub Credentials Vault entry;
//        2. the publish modal is a CONTROLLED `<Modal open={open}>` (never a
//           static Modal helper), opens external pages only through
//           `marketOpenExternal` (never `window.open`), registers no document
//           keydown listener, and carries zero emoji;
//        3. the modal talks to the per-bot Credentials Vault (`githubCredentials`,
//           `verifyGitHubCredential`, `botCredentialsCreate`) and the publish
//           IPCs (`publishCandidates`, `previewPublish`, `publish`), with ZERO
//           Device Flow / Client ID remnants;
//        4. the mandatory preview gate cannot be bypassed: Publish is disabled
//           unless a bot credential is selected + `preview.passed` +
//           `confirmedPublic`, and editing metadata clears the preview +
//           confirmation checkbox so a stale package hash can never be confirmed;
//        5. every `market.publish.*` key exists in the MessageKey union, zh, en,
//           and all seven shipped locale packs with placeholders intact, and the
//           retired Device Flow / Client ID keys are gone from all nine locales.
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

// Built from pieces on purpose: this file must be able to NAME the retired
// identifiers (to prove they are gone) without matching the lane's no-hits grep.
const RETIRED_METHODS = [
  ['github', 'Auth', 'Status'].join(''),
  ['github', 'Device', 'Start'].join(''),
  ['github', 'Device', 'Poll'].join(''),
  ['github', 'Disconnect'].join(''),
  ['client', 'Id'].join(''),
  ['FATIAO', 'GITHUB', 'MARKET', 'CLIENT', 'ID'].join('_'),
]
const RETIRED_KEYS = [
  ['market', 'publish', 'connectedAs'].join('.'),
  ['market', 'publish', 'disconnect'].join('.'),
  ['market', 'publish', 'disconnecting'].join('.'),
  ['market', 'publish', 'disconnectError'].join('.'),
  ['market', 'publish', 'connectBtn'].join('.'),
  ['market', 'publish', 'connecting'].join('.'),
  ['market', 'publish', 'authStatusError'].join('.'),
  ['market', 'publish', 'client', 'IdLabel'].join('.'),
  ['market', 'publish', 'client', 'IdPlaceholder'].join('.'),
  ['market', 'publish', 'client', 'IdHint'].join('.'),
  ['market', 'publish', 'deviceTitle'].join('.'),
  ['market', 'publish', 'deviceInstruction'].join('.'),
  ['market', 'publish', 'deviceCopyCode'].join('.'),
  ['market', 'publish', 'deviceOpenPage'].join('.'),
  ['market', 'publish', 'deviceWaiting'].join('.'),
  ['market', 'publish', 'deviceExpiresIn'].join('.'),
  ['market', 'publish', 'deviceCancel'].join('.'),
  ['market', 'publish', 'deviceExpired'].join('.'),
  ['market', 'publish', 'deviceDenied'].join('.'),
  ['market', 'publish', 'deviceError'].join('.'),
  ['market', 'publish', 'devicePollError'].join('.'),
]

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

check('MarketPage resolves the active Bot id from SessionContext and passes it to the modal', () => {
  assert.match(
    marketPage,
    /import \{ useSession \} from '\.\.\/state\/SessionContext'/,
    'MarketPage must import useSession',
  )
  assert.match(marketPage, /const \{ store \} = useSession\(\)/, 'MarketPage must read the session store')
  assert.match(
    marketPage,
    /const activeBotId = store\.activeBotId \?\? 'default'/,
    'activeBotId must fall back to default',
  )
  assert.match(
    marketPage,
    /<CommunityPublishModal\n\s+open=\{publishModalOpen\}\n\s+kind=\{kindForTab\(tab\)\}\n\s+activeBotId=\{activeBotId\}\n\s+onClose=\{\(\) => setPublishModalOpen\(false\)\}\n\s+onPublished=\{\(\) => \{/,
    'CommunityPublishModal props drifted or lost activeBotId',
  )
  assert.ok(marketPage.includes('setCommunityRefreshKey((k) => k + 1)'), 'publish success must refresh the shelf')
  assert.ok(marketPage.includes('onRefresh?.()'), 'publish success must notify the page refresh callback')
})

// ── 2. Modal source contracts ─────────────────────────────────────────────────
check('CommunityPublishModal is a single controlled <Modal open={open}> with the polished layout', () => {
  assert.equal(count(modal, /<Modal\b/g), 1, 'expected exactly one <Modal> in the publish modal')
  assert.match(modal, /<Modal\n\s+open=\{open\}/, 'the publish modal must be controlled by open={open}')
  assert.equal(count(modal, /Modal\.(?:confirm|info|error|success|warning)\s*\(/g), 0, 'static Modal helper found')
  assert.ok(modal.includes("width={760}"), 'modal width polish lost')
  assert.ok(modal.includes('centered'), 'modal centered polish lost')
  assert.ok(modal.includes("maxHeight: '70vh', overflowY: 'auto', paddingRight: 4"), 'modal body scroll cap lost')
  assert.ok(modal.includes('destroyOnClose'), 'destroyOnClose lost')
  assert.ok(modal.includes('ft-market-direct-list') && modal.includes('maxHeight: 196'), 'candidate list height cap lost')
  assert.ok(
    modal.includes('selectedSlug === candidate.slug && candidate.slug !== candidate.name'),
    'secondary slug line must only render for the selected candidate with a distinct slug',
  )
  assert.match(modal, /activeBotId = 'default'/, 'modal must accept optional activeBotId defaulting to default')
})

check('publish modal calls every frozen Credentials Vault / publish IPC method', () => {
  for (const method of [
    'githubCredentials',
    'verifyGitHubCredential',
    'publishCandidates',
    'previewPublish',
    'publish',
  ]) {
    assert.ok(
      new RegExp(`api\\(\\)\\.market\\.${method}\\(`).test(modal),
      `missing api().market.${method}(...) call`,
    )
  }
  assert.ok(modal.includes('api().botCredentialsCreate('), 'missing botCredentialsCreate(...) call')
  assert.ok(modal.includes("kind: 'api_key'"), 'quick-add must save an api_key credential')
  assert.ok(
    modal.includes("allowedDomains: ['api.github.com', 'github.com']"),
    'quick-add must scope to api.github.com and github.com',
  )
  assert.ok(modal.includes("authScheme: 'bearer'"), 'quick-add must use bearer auth')
  assert.ok(modal.includes('allowBashEnv: false'), 'quick-add must keep allowBashEnv false')
  assert.ok(modal.includes('apiKey: secret'), 'quick-add must pass the secret as apiKey')
  assert.match(modal, /api\(\)\.marketOpenExternal\(\{/, 'external links must use marketOpenExternal')
  assert.ok(
    modal.includes("openExternalUrl('https://github.com/settings/tokens')"),
    'create-token link must open the GitHub tokens page via marketOpenExternal',
  )
})

check('zero Device Flow / Client ID remnants in renderer marketplace files and env.d.ts', () => {
  for (const [label, src] of [
    ['MarketPage.tsx', marketPage],
    ['CommunityPublishModal.tsx', modal],
    ['marketTypes.ts', marketTypes],
    ['env.d.ts', envDts],
  ]) {
    for (const retired of RETIRED_METHODS) {
      assert.equal(src.includes(retired), false, `${label} still references ${retired}`)
    }
  }
  assert.equal(modal.includes('setInterval('), false, 'device-flow countdown ticker must be gone')
  assert.equal(modal.includes('setTimeout('), true, 'copy-feedback timer should remain (but no polling loop)')
  assert.equal(modal.includes('pollTimer'), false, 'poll timer refs must be gone')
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

check('Bot Credentials Vault selector defaults to active bot and reloads credentials on open', () => {
  assert.match(
    modal,
    /const credentialsPromise = api\(\)\.market\.githubCredentials\(\{\}\)\s*\n\s*const candidatesPromise = api\(\)\.market\.publishCandidates\(\{ kind \}\)/,
    'githubCredentials and publishCandidates must load in parallel on open',
  )
  assert.match(modal, /const preferred = activeBotId \|\| 'default'/, 'default bot must prefer activeBotId')
  assert.match(modal, /nextBots\.some\(\(bot\) => bot\.id === preferred\)/, 'must pick activeBotId when present')
  assert.match(modal, /nextBots\[0\]\?\.id \?\? 'default'/, 'must fall back to the first bot then default')
  assert.match(modal, /credentials\.filter\(\(c\) => c\.botId === selectedBotId\)/, 'must filter credentials to selected bot')
  assert.match(modal, /setSelectedCredentialId\(botCreds\[0\]\?\.credentialId \?\? ''\)/, 'must auto-select the first bot credential')
  assert.match(modal, /const handleSelectBot = \(nextBotId: string\) => \{[\s\S]*?setSelectedCredentialId\(nextCreds\[0\]\?\.credentialId \?\? ''\)[\s\S]*?setVerifyResult\(null\)[\s\S]*?setVerifyError\(null\)/, 'switching bots must select its first credential and clear verification state')
})

check('Verify button surfaces @login on success and an error Alert on failure', () => {
  assert.match(modal, /api\(\)\.market\.verifyGitHubCredential\(\{ botId, credentialId \}\)/, 'verify IPC shape drifted')
  assert.match(modal, /value\.valid \?[\s\S]*?setVerifyResult\(value\)|if \(value\.valid\) \{[\s\S]*?setVerifyResult\(value\)/, 'valid result must be stored')
  assert.ok(modal.includes('verifyResult?.valid'), 'verified state must gate the green tag')
  assert.ok(modal.includes('<Tag color="green">'), 'verified result must show a green Tag')
  assert.ok(modal.includes("'market.publish.verifiedAs'"), 'verified-as copy key missing')
  assert.ok(modal.includes('verifyError ? ('), 'verify failure must render an error alert')
  assert.ok(modal.includes("'market.publish.verifyFailed'"), 'verify failure copy key missing')
})

check('inline quick-add form stores token in Bot Credentials and auto-verifies', () => {
  assert.ok(modal.includes('Input.Password'), 'token input must be a password field')
  assert.ok(modal.includes('autoComplete="off"'), 'token field must disable autocomplete')
  assert.ok(modal.includes("setNewTokenSecret('')"), 'token secret must be cleared after save/close')
  assert.equal(modal.includes('localStorage'), false, 'token secret must never touch localStorage')
  assert.ok(modal.includes('setShowAddToken(false)'), 'quick-add form must collapse after save')
  assert.match(modal, /const reloadRes = await api\(\)\.market\.githubCredentials\(\{\}\)/, 'must reload credentials after save')
  assert.match(modal, /createdId && botCreds\.some\(\(c\) => c\.credentialId === createdId\)/, 'must auto-select the newly created credential id')
  assert.match(modal, /await runVerify\(selectedBotId, nextCredentialId\)/, 'must auto-verify the newly saved credential')
  assert.ok(modal.includes("'market.publish.tokenScopeHint'"), 'token scope hint missing')
  assert.ok(modal.includes("'market.publish.openTokensPage'"), 'create-token link copy missing')
  assert.ok(modal.includes("'market.publish.saveTokenBtn'"), 'save token button copy missing')
  assert.ok(modal.includes("'market.publish.noCredentials'"), 'empty-vault notice missing')
  assert.ok(modal.includes("'market.publish.vaultHint'"), 'vault hint missing')
  assert.match(modal, /showAddToken \|\| !selectedBotHasCredentials/, 'empty vault must open quick-add directly')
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

check('Publish is blocked unless credential selected + passed + explicitly confirmed', () => {
  assert.match(
    modal,
    /disabled=\{\s*!Boolean\(\s*selectedBotId &&\s*selectedCredentialId &&\s*preview\.passed &&\s*confirmedPublic &&\s*!publishing,?\s*\)\s*\}/,
    'publish button must be disabled unless a credential is selected, preview passed and confirmed',
  )
  assert.match(
    modal,
    /if \(\s*!preview \|\|\s*!preview\.passed \|\|\s*!selectedBotId \|\|\s*!selectedCredentialId \|\|\s*!confirmedPublic \|\|\s*publishing\s*\)/,
    'handlePublish must re-check the gate',
  )
  assert.ok(modal.includes("'market.publish.confirmCheckbox'"), 'explicit confirmation checkbox copy missing')
  assert.ok(modal.includes("'market.publish.failedTitle'"), 'failed scan title missing')
  assert.match(modal, /botId: selectedBotId,\s*credentialId: selectedCredentialId,/, 'publish must pass the selected bot credential')
  assert.match(modal, /confirmHash: preview\.packageHash,\s*confirmed: true/, 'publish must echo the previewed package hash')
  assert.ok(modal.includes("license === 'none' ? undefined : license"), 'license none must map to undefined')
})

check('published result shows repo, short SHA, topic, external open, copy URL and index note', () => {
  assert.ok(modal.includes('result.commitSha.slice(0, 8)'), 'short commit SHA missing')
  assert.ok(modal.includes('openExternalUrl(result.repoUrl)'), 'open repo must go through marketOpenExternal')
  assert.ok(modal.includes("copyText('url', result.repoUrl)"), 'copy repo URL action missing')
  assert.ok(modal.includes("'market.publish.indexNote'"), 'crawler indexing note missing')
  assert.ok(modal.includes('onPublished?.()'), 'onPublished callback missing')
})

// ── 3. env.d.ts nested market bridge ──────────────────────────────────────────
check('env.d.ts declares the nested market block with exactly the five vault/publish IPC methods', () => {
  const at = envDts.indexOf('    market: {')
  assert.ok(at >= 0, 'missing nested market: { block in env.d.ts')
  const close = envDts.indexOf('\n    }\n', at)
  assert.ok(close > at, 'nested market block is unterminated')
  const block = envDts.slice(at, close)
  for (const method of [
    'githubCredentials',
    'verifyGitHubCredential',
    'publishCandidates',
    'previewPublish',
    'publish',
  ]) {
    assert.ok(new RegExp(`\\b${method}\\s*:`).test(block), `env.d.ts market block missing ${method}`)
  }
  for (const retired of RETIRED_METHODS) {
    assert.equal(block.includes(retired), false, `env.d.ts market block still declares ${retired}`)
  }
  assert.ok(
    at < envDts.indexOf('marketList:'),
    'market block must sit above the existing marketList declaration',
  )
})

check('marketTypes.ts exports the Route A vault/publish types', () => {
  for (const name of [
    'MarketGitHubCredentialChoice',
    'MarketGitHubBotSummary',
    'MarketGitHubCredentialsResponse',
    'MarketGitHubVerifyResult',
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
      new RegExp(`export (?:type|interface) ${name}\\b`).test(marketTypes),
      `marketTypes.ts missing export ${name}`,
    )
  }
  for (const retired of ['MarketGitHubAuthStatus', 'MarketGitHubDeviceStart', 'MarketGitHubDevicePoll']) {
    assert.equal(marketTypes.includes(retired), false, `marketTypes.ts still declares ${retired}`)
  }
  const argsAt = marketTypes.indexOf('export interface MarketPublishArgs')
  assert.ok(argsAt >= 0, 'MarketPublishArgs vanished')
  const argsBlock = marketTypes.slice(argsAt, marketTypes.indexOf('\n}', argsAt))
  assert.match(argsBlock, /\bbotId: string\b/, 'MarketPublishArgs missing botId')
  assert.match(argsBlock, /\bcredentialId: string\b/, 'MarketPublishArgs missing credentialId')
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
    'market.publish.botLabel',
    'market.publish.verifyBtn',
    'market.publish.saveTokenBtn',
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

check('retired Device Flow / Client ID keys are gone from i18n.ts', () => {
  for (const key of RETIRED_KEYS) {
    assert.equal(i18nSrc.includes(key), false, `i18n.ts still carries retired key ${key}`)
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
    for (const key of RETIRED_KEYS) {
      assert.equal(key in dict, false, `${code} still carries retired key ${key}`)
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
check('NEG: emoji, window.open, keydown and retired-IPC predicates catch synthetic bad sources', () => {
  assert.notEqual('\u{1F680}'.match(EMOJI), null)
  assert.equal(count('window.open("https://example.com")', /window\.open\s*\(/g), 1)
  assert.equal(count('document.addEventListener("keydown", () => {})', /document\.addEventListener\s*\(\s*['"]keydown/g), 1)
  assert.equal(count('Modal.confirm({ title: "x" })', /Modal\.(?:confirm|info|error|success|warning)\s*\(/g), 1)
  const sampleRetiredCall = `api().market.${['github', 'Device', 'Start'].join('')}()`
  assert.equal(RETIRED_METHODS.some((m) => sampleRetiredCall.includes(m)), true)
  const sampleRetiredKey = `'${RETIRED_KEYS[RETIRED_KEYS.length - 1]}'`
  assert.equal(RETIRED_KEYS.some((k) => sampleRetiredKey.includes(k)), true)
})

const failed = failures.length
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
