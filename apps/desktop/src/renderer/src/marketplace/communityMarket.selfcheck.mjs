// why: the Market page grew a SECOND shelf. Before this, the page was the Steam
//      Workshop only: with Steam absent it rendered an offline notice and nothing
//      else, and there was no way to install a skill/plugin/bot from GitHub. The
//      dual-source page makes three product promises that no unit test can see,
//      because they are source shapes:
//        1. the Community Market is the DEFAULT source and it is reachable with
//           Steam switched off — the Workshop source switch exists ONLY when
//           `workshopStatus()` reports Steam as available (a switch onto a shelf
//           that cannot install anything is a dead end, not a choice);
//        2. the community right slot offers "install from GitHub" and NEVER the
//           Workshop publish button (publishing lives with the Steam shelf);
//        3. installing somebody else's pack is never silent: main answers
//           `needs_confirm` and the renderer must show the static-scan report in a
//           CONTROLLED `<Modal open=...>` — no static `Modal.confirm`, no
//           document-level keydown handler, and every external link goes through
//           `marketOpenExternal` so main stays the allowlist.
//      It also pins the copy: every `market.*` key the two components reference has
//      to exist in the `i18n.ts` union + zh + en + all seven shipped locale packs,
//      or six locales silently render the en fallback.
//
// run: node --import tsx apps/desktop/src/renderer/src/marketplace/communityMarket.selfcheck.mjs
//      FATIAO_COMMUNITY_MUT=source-workshop    ... (must exit 1)  default source flips to workshop
//      FATIAO_COMMUNITY_MUT=no-steam-gate      ... (must exit 1)  the source switch loses its Steam gate
//      FATIAO_COMMUNITY_MUT=upload-in-community ... (must exit 1) the publish button leaks into the community slot
//      FATIAO_COMMUNITY_MUT=static-modal       ... (must exit 1)  a static Modal helper sneaks in
//      FATIAO_COMMUNITY_MUT=window-open        ... (must exit 1)  a raw window.open bypasses marketOpenExternal
//      FATIAO_COMMUNITY_MUT=doc-keydown        ... (must exit 1)  a document keydown listener sneaks in
//      FATIAO_COMMUNITY_MUT=locale-gap         ... (must exit 1)  one shipped locale loses a market key
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatBytes, pickItemDisplay, repoUrl } from './marketTypes.ts'

const here = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(here, '..')
const MARKET_PAGE_PATH = join(here, 'MarketPage.tsx')
const COMMUNITY_LIST_PATH = join(here, 'CommunityMarketList.tsx')
const MARKET_TYPES_PATH = join(here, 'marketTypes.ts')
const I18N_PATH = join(RENDERER, 'i18n', 'i18n.ts')
const LOCALES_DIR = join(RENDERER, 'i18n', 'locales')

const MODES = [
  'source-workshop',
  'no-steam-gate',
  'upload-in-community',
  'static-modal',
  'window-open',
  'doc-keydown',
  'locale-gap',
]
const MUT = process.env.FATIAO_COMMUNITY_MUT ?? ''
if (MUT && !MODES.includes(MUT)) {
  console.error(`unknown FATIAO_COMMUNITY_MUT=${MUT}`)
  process.exit(2)
}

// ── the sources, as the mutation under test leaves them ─────────────────────
function readMarketPage() {
  let src = readFileSync(MARKET_PAGE_PATH, 'utf8')
  if (MUT === 'source-workshop') {
    // The pre-fix shape: the Workshop is the default shelf even without Steam.
    const mutated = src.replace(
      "useState<MarketSource>('community')",
      "useState<MarketSource>('workshop')",
    )
    assert.notEqual(mutated, src, 'mutation needs the community default to flip')
    src = mutated
  }
  if (MUT === 'no-steam-gate') {
    const mutated = src.replace('{steamAvailable ? (', '{true ? (')
    assert.notEqual(mutated, src, 'mutation needs a steamAvailable gate in the header')
    src = mutated
  }
  if (MUT === 'upload-in-community') {
    const anchor = "{source === 'community' ? ("
    assert.ok(src.includes(anchor), 'mutation needs the community branch')
    src = src.replace(
      anchor,
      `${anchor}\n          <WorkshopUploadButton kind="skill" items={skillItems} />`,
    )
  }
  return src
}

function readCommunityList() {
  let src = readFileSync(COMMUNITY_LIST_PATH, 'utf8')
  const anchor = 'const api = (): Window'
  assert.ok(src.includes(anchor), 'the list lost its api() helper')
  if (MUT === 'static-modal') {
    src = src.replace(anchor, `Modal.confirm({ title: 'x' })\n\n${anchor}`)
  }
  if (MUT === 'window-open') {
    src = src.replace(anchor, `window.open('https://github.com')\n\n${anchor}`)
  }
  if (MUT === 'doc-keydown') {
    src = src.replace(anchor, `document.addEventListener('keydown', () => {})\n\n${anchor}`)
  }
  return src
}

const marketPage = readMarketPage()
const communityList = readCommunityList()
const marketTypesSrc = readFileSync(MARKET_TYPES_PATH, 'utf8')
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

// ── 1. MarketPage: community first, Workshop only when Steam says so ─────────
check('MarketPage DEFAULTS the source to the community market', () => {
  assert.match(
    marketPage,
    /useState<MarketSource>\('community'\)/,
    "the source state must start as 'community' — the page must work with Steam off",
  )
  assert.match(marketPage, /export type MarketSource = 'community' \| 'workshop'/, 'MarketSource union drifted')
  assert.match(marketPage, /export type MarketTab = 'skills' \| 'plugins' \| 'bots'/, 'MarketTab union drifted')
})

check('MarketPage probes workshopStatus once and derives steamAvailable fail-closed', () => {
  assert.equal(
    count(marketPage, /api\(\)\.workshopStatus\?\.\(\)/g),
    1,
    'the Steam probe must run exactly once (a second one re-runs on every render)',
  )
  assert.match(
    marketPage,
    /const ok = Boolean\(res\?\.ok && res\.value\?\.available === true\)/,
    'Steam is available only when ok AND available === true',
  )
  assert.match(
    marketPage,
    /catch \{\s*\n\s*if \(!cancelled\) setSteamAvailable\(false\)/,
    'a refused probe must fall back to "no Steam" without throwing',
  )
  assert.match(marketPage, /setSteamAvailable\(false\)/, 'a failed probe must fall back to "no Steam"')
  assert.match(marketPage, /\}, \[\]\)/, 'the probe must mount once, not per tab switch')
})

check('the Workshop source switch renders ONLY when Steam is available', () => {
  assert.match(marketPage, /\{steamAvailable \? \(\s*\n\s*<Segmented/, 'the source switch must be Steam-gated')
  assert.match(marketPage, /data-ft-market-source="1"/, 'the source switch lost its marker attribute')
  for (const key of ['market.source.community', 'market.source.workshop']) {
    assert.ok(marketPage.includes(key), `the source switch lost ${key}`)
  }
})

check('losing Steam drops the page back to the community shelf', () => {
  assert.match(
    marketPage,
    /if \(!steamAvailable && source === 'workshop'\) setSource\('community'\)/,
    'a workshop source with no Steam must collapse to community',
  )
})

// ── 2. the one right slot: GitHub install (community) vs publish (workshop) ──
const COMMUNITY_BRANCH_START = "{source === 'community' ? ("
const COMMUNITY_BRANCH_END = ") : tab === 'skills' ? ("

check('the community branch offers "install from GitHub" (and nothing uploadable)', () => {
  const at = marketPage.indexOf(COMMUNITY_BRANCH_START)
  assert.ok(at >= 0, 'the right slot lost its community branch')
  const end = marketPage.indexOf(COMMUNITY_BRANCH_END, at)
  assert.ok(end > at, 'the community branch lost its boundary')
  const branch = marketPage.slice(at, end)
  assert.ok(branch.includes('data-ft-market-direct-btn="1"'), 'the community slot lost the GitHub install button')
  assert.ok(branch.includes('market.direct.openBtn'), 'the GitHub install button lost its label')
  assert.equal(
    count(branch, /<WorkshopUploadButton\b/g),
    0,
    'the Workshop publish button must never render in the community source',
  )
})

check('the workshop branch keeps one publish button per tab', () => {
  assert.equal(
    count(marketPage, /<WorkshopUploadButton\s+kind="(?:skill|plugin|bot)"/g),
    3,
    'the workshop source must keep kind="skill" | "plugin" | "bot"',
  )
})

check('the local catalog reads only happen on the workshop source', () => {
  const gate = marketPage.indexOf("if (source !== 'workshop') return")
  assert.ok(gate >= 0, 'the picker effect must stand down outside the workshop source')
  const skills = marketPage.indexOf('api().skillsList({ catalog: true })')
  const plugins = marketPage.indexOf('api().pluginsList({})')
  assert.ok(skills > gate, 'skillsList must sit behind the workshop gate')
  assert.ok(plugins > gate, 'pluginsList must sit behind the workshop gate')
})

check('the community shelf is wired to the page (kind + refresh + direct modal)', () => {
  for (const wiring of [
    'kind={kindForTab(tab)}',
    'refreshKey={communityRefreshKey}',
    'directModalOpen={directModalOpen}',
    'onCloseDirectModal={() => setDirectModalOpen(false)}',
    'onInstalled={handleCommunityChanged}',
  ]) {
    assert.ok(marketPage.includes(wiring), `CommunityMarketList lost ${wiring}`)
  }
  assert.match(
    marketPage,
    /if \(changed\.kind === 'plugin' \|\| changed\.pluginsChanged\) notifyPluginUiReload\(\)/,
    'a plugin install must reload the plugin UI',
  )
  assert.match(
    marketPage,
    /if \(changed\.kind === 'bot' && changed\.botId && onInstall\) \{/,
    'a bot install must open the new bot',
  )
})

// ── 3. CommunityMarketList: controlled dialogs, no shadow IPC surface ───────
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/u

for (const [file, src] of [
  ['MarketPage.tsx', marketPage],
  ['CommunityMarketList.tsx', communityList],
  ['marketTypes.ts', marketTypesSrc],
]) {
  check(`${file} carries zero emoji characters`, () => {
    const hit = src.match(EMOJI)
    assert.equal(hit, null, `emoji found: ${hit?.[0] ?? ''}`)
  })
}

check('CommunityMarketList never uses a static Modal helper', () => {
  assert.equal(count(communityList, /Modal\.(?:confirm|info|error|success|warning)\s*\(/g), 0, 'static Modal helper found')
})

check('CommunityMarketList never registers a document keydown listener', () => {
  assert.equal(count(communityList, /document\.addEventListener\s*\(\s*['"]keydown/g), 0, 'document keydown listener found')
  assert.equal(count(marketPage, /document\.addEventListener\s*\(\s*['"]keydown/g), 0, 'MarketPage grew a document keydown listener')
})

check('both dialogs are CONTROLLED <Modal open=...> elements', () => {
  assert.equal(count(communityList, /<Modal\b/g), 2, 'expected exactly two controlled modals (safety + GitHub install)')
  assert.match(communityList, /open=\{pendingConfirm !== null\}/, 'the safety dialog must be controlled by pendingConfirm')
  assert.match(communityList, /open=\{directModalOpen\}/, 'the GitHub install dialog must be controlled by its open prop')
  assert.ok(communityList.includes('market.safety.title'), 'the safety dialog lost its title key')
  assert.ok(communityList.includes('market.direct.title'), 'the GitHub install dialog lost its title key')
})

check('external links go through marketOpenExternal and never window.open', () => {
  assert.equal(count(communityList, /window\.open\s*\(/g), 0, 'raw window.open bypasses the shell allowlist')
  assert.equal(count(marketPage, /window\.open\s*\(/g), 0, 'MarketPage opened a raw window')
  assert.match(communityList, /api\(\)\.marketOpenExternal\(\{ url: target \}\)/, 'marketOpenExternal must be the only opener')
  assert.ok(communityList.includes('market.openExternalFailed'), 'a refused open must surface a message')
})

check('a third-party package installs only after confirmed: true + confirmHash', () => {
  assert.match(
    communityList,
    /confirmed: true, confirmHash: pending\.scan\.packageHash/,
    'the confirmation must echo the scanned package hash',
  )
  assert.match(communityList, /status === 'needs_confirm'/, 'needs_confirm must be handled explicitly')
  assert.ok(communityList.includes('market.safety.findingsTitle'), 'the dialog must show the findings')
  assert.ok(communityList.includes('market.safety.cleanNotice'), 'a clean scan must say so')
})

check('a GitHub repo can be inspected and installed directly, without an index wait', () => {
  assert.match(communityList, /api\(\)\.marketInspectRepo\(\{ input \}\)/, 'the inspect call lost its shape')
  assert.match(communityList, /directItem: candidate/, 'a discovered candidate must install as directItem')
  assert.ok(communityList.includes('market.direct.noPackages'), 'an empty repo must explain itself')
  assert.ok(communityList.includes('market.direct.foundCount'), 'a non-empty repo must report the count')
})

check('the shelf asks main for the list, the readme and uninstall by id', () => {
  assert.match(communityList, /api\(\)\.marketList\(\{ kind,/, 'marketList must be asked per kind')
  assert.match(communityList, /forceRefresh: true/, 'the refresh button must force a refetch')
  assert.match(communityList, /api\(\)\.marketReadme\(\{/, 'the detail drawer must fetch the README')
  assert.match(communityList, /api\(\)\.marketUninstall\(\{/, 'uninstall must go through marketUninstall')
  assert.ok(communityList.includes('market.offlineNotice'), 'the offline fallback notice is gone')
})

check('safety confirmation modal renders AFTER direct install modal and above it', () => {
  const directAt = communityList.indexOf('open={directModalOpen}')
  const safetyAt = communityList.indexOf('open={pendingConfirm !== null}')
  assert.ok(directAt >= 0, 'the direct GitHub install modal lost its controlled open prop')
  assert.ok(safetyAt >= 0, 'the safety confirmation modal lost its controlled open prop')
  assert.ok(
    safetyAt > directAt,
    'the safety confirmation modal must render after the direct install modal so it stacks on top',
  )
  assert.match(
    communityList.slice(safetyAt),
    /zIndex=\{1050\}/,
    'the safety confirmation modal must carry an explicit higher zIndex',
  )
})

check("busyKey says installing (never subscribing) and the direct candidate button matches", () => {
  const start = communityList.indexOf('const busyKey')
  const end = communityList.indexOf('const rowActions', start)
  assert.ok(start >= 0 && end > start, 'the busyKey helper lost its boundaries')
  const busyKeySrc = communityList.slice(start, end)
  assert.match(busyKeySrc, /'workshop\.installing'/, 'busyKey must report workshop.installing')
  assert.equal(
    count(communityList, /'workshop\.subscribing'/g),
    0,
    'workshop.subscribing must never appear (Community Market installs directly, not via Steam)',
  )
  assert.match(
    communityList,
    /candidateBusy \? 'workshop\.installing' : 'workshop\.install'/,
    'the direct candidate button must use workshop.installing while busy',
  )
})

check('activeDetail derives from fresh items and async load/openDetail are sequence-guarded', () => {
  assert.match(
    communityList,
    /const activeDetail = useMemo\(\s*\(\) => \(detail \? \(items\.find\(\(row\) => row\.id === detail\.id\) \?\? detail\) : null\)/,
    'activeDetail must be derived from the latest items row while falling back to detail',
  )
  assert.match(communityList, /open=\{activeDetail !== null\}/, 'the Drawer must render from activeDetail')
  assert.match(communityList, /const loadSeqRef = useRef\(0\)/, 'load needs a sequence ref')
  assert.match(communityList, /const readmeSeqRef = useRef\(0\)/, 'openDetail needs a sequence ref')
  assert.match(communityList, /const seq = \+\+loadSeqRef\.current/, 'load must stamp each request')
  assert.match(communityList, /seq !== loadSeqRef\.current/, 'load must ignore stale resolutions')
  assert.match(communityList, /const seq = \+\+readmeSeqRef\.current/, 'openDetail must stamp each request')
  assert.match(communityList, /seq !== readmeSeqRef\.current/, 'openDetail must ignore stale resolutions')
  assert.match(
    communityList,
    /useEffect\(\(\) => \{\s*readmeSeqRef\.current \+= 1\s*setDetail\(null\)/,
    'changing kind must clear the open detail',
  )
})

// ── 4. pure helpers actually behave ─────────────────────────────────────────
check('formatBytes renders the list sizes', () => {
  assert.equal(formatBytes(12 * 1024), '12 KB')
  assert.equal(formatBytes(292 * 1024 * 1024), '292 MB')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(0), '')
  assert.equal(formatBytes(-1), '')
  assert.equal(formatBytes(undefined), '')
  assert.equal(formatBytes(Number.NaN), '')
  assert.notEqual(formatBytes(2048), 'NaN KB')
})

check('pickItemDisplay picks the locale side of the bilingual name', () => {
  const item = { name: '中文名', nameEn: 'English Name' }
  assert.equal(pickItemDisplay(item, 'zh'), '中文名')
  assert.equal(pickItemDisplay(item, 'zh-hant'), '中文名')
  assert.equal(pickItemDisplay(item, 'en'), 'English Name')
  assert.equal(pickItemDisplay(item, 'ja'), 'English Name')
  assert.equal(pickItemDisplay(item, 'ar'), 'English Name')
  assert.equal(pickItemDisplay({ name: '只有中文' }, 'en'), '只有中文')
})

check('repoUrl only ever produces an https URL', () => {
  assert.equal(repoUrl('owner/repo'), 'https://github.com/owner/repo')
  assert.equal(repoUrl('https://github.com/owner/repo.git'), 'https://github.com/owner/repo')
  assert.equal(repoUrl(''), undefined)
  assert.equal(repoUrl(undefined), undefined)
})

// ── 5. every referenced key exists in all nine dictionaries ─────────────────
const KEY_RE = /['"]((?:market|marketplace|workshop|common|toolRow)\.[A-Za-z0-9_.]+)['"]/g
const referenced = [
  ...new Set(
    (marketPage.match(KEY_RE) ?? [])
      .concat(communityList.match(KEY_RE) ?? [])
      .map((hit) => hit.replace(/^['"]|['"]$/g, '')),
  ),
].sort()

check('both components reference at least 25 i18n keys', () => {
  assert.ok(referenced.length >= 25, `expected a broad key surface, saw ${referenced.length}`)
  assert.ok(referenced.some((k) => k.startsWith('market.safety.')), 'the safety copy vanished')
  assert.ok(referenced.some((k) => k.startsWith('market.direct.')), 'the GitHub copy vanished')
})

check('every referenced key is in the i18n.ts union', () => {
  const missing = referenced.filter((key) => !i18nSrc.includes(`| '${key}'`))
  assert.deepEqual(missing, [], `not in the MessageKey union: ${missing.join(', ')}`)
})

const enBlock = i18nSrc.split('const en: Record<MessageKey, string> = {')[1] ?? ''
const zhBlock = i18nSrc.split('const zh: Record<MessageKey, string> = {')[1] ?? ''
check('every referenced key has a zh value in i18n.ts', () => {
  const missing = referenced.filter((key) => !zhBlock.includes(`'${key}':`))
  assert.deepEqual(missing, [], `no zh row: ${missing.join(', ')}`)
})
check('every referenced key has an en value in i18n.ts', () => {
  const missing = referenced.filter((key) => !enBlock.includes(`'${key}':`))
  assert.deepEqual(missing, [], `no en row: ${missing.join(', ')}`)
})

const LOCALE_FILES = readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.json')).sort()
check('all seven shipped locale packs are present', () => {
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
  check(`${file} carries every referenced key (and stays 2-space JSON)`, () => {
    const raw = readFileSync(join(LOCALES_DIR, file), 'utf8')
    const dict = JSON.parse(raw)
    if (MUT === 'locale-gap') delete dict['market.safety.cleanNotice']
    const missing = referenced.filter((key) => typeof dict[key] !== 'string' || dict[key].trim() === '')
    assert.deepEqual(missing, [], `missing/empty: ${missing.slice(0, 4).join(', ')}`)
    const brand = referenced.filter((key) => /fatiao/.test(String(dict[key])))
    assert.deepEqual(brand, [], `lowercase fatiao in: ${brand.join(', ')}`)
    if (MUT !== 'locale-gap') {
      assert.equal(raw, `${JSON.stringify(dict, null, 2)}\n`, 'locale JSON must stay 2-space formatted with a trailing newline')
    }
  })
}

const failed = failures.length
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
