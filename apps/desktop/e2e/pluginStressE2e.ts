/**
 * pluginStressE2e — headless stress over the CURRENT implemented tool
 * families (host file/browser/desktop/static tools + the real bundled plugin
 * packs). windows/web/todo/ask/memory/automation are retired or workshop-only
 * and are no longer bundled; this harness asserts the actual bundle.
 * No network and no credentials.
 *
 * Run: node apps/desktop/scripts/run-tools-e2e.mjs with E2E_ENTRY=pluginStressE2e
 *   or: ../../node_modules/electron-vite/bin/electron-vite.js build && ../../node_modules/electron/dist/electron.exe out/main/pluginStressE2e.js
 */
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setSessionsDataRoot, ensureSessionDir } from '../src/main/session/store'
import { setArtifactDataRoot } from '../src/main/artifact/store'
import { setCurrentAgentSessionId, setCurrentAgentRunId } from '../src/main/agent/runContext'
import { listTools, invokeTool } from '../src/main/tools'
import { registerE2eHostTools, prepareE2ePluginBundle } from './e2eToolWiring'
import { listEnabledPluginToolDefs, invokePluginTool } from '../src/main/pluginRuntime'
import type { Observation } from '../src/main/tools'

type Result = { name: string; pass: boolean; expect: string; observation: Observation; ms: number; blocked?: boolean; reason?: string; blockedReason?: string }
type FamilyRow = { family: string; cases: string[]; pass: number; fail: number; blocked: number; notes: string }

const results: Result[] = []
const familyRows: FamilyRow[] = []
function addFamilyRow(r: FamilyRow) { familyRows.push(r) }
function isObs(o: unknown): o is Observation { return !!o && typeof o === 'object' && 'ok' in (o as object) }

async function runCase(name: string, args: unknown, check: (o: Observation) => boolean, expect: string): Promise<Observation> {
  const t0 = Date.now()
  let obs: Observation
  try { obs = await invokeTool(name, args) } catch (e) { obs = { ok: false, message: e instanceof Error ? e.message : String(e) } }
  if (!isObs(obs)) obs = { ok: false, message: 'non-observation return' }
  const pass = check(obs)
  results.push({ name, pass, expect, observation: obs, ms: Date.now() - t0 })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} (${Date.now() - t0}ms) expect=${expect} | ${obs.ok ? `ok ${JSON.stringify(obs.value ?? null).slice(0, 120)}` : `fail ${obs.message ?? ''} ${obs.fatiaoCode ? `[${obs.fatiaoCode}]` : ''}`.slice(0, 200)}`)
  return obs
}

function markBlocked(name: string, reason: string, expect: string) {
  results.push({ name, pass: false, blocked: true as const, reason, blockedReason: reason, expect, observation: { ok: false, message: `blocked: ${reason}` }, ms: 0 })
  console.log(`BLOCKED ${name} expect=${expect} | ${reason}`)
}

function okFalse(o: Observation) { return o.ok === false }

// Host-seat native pack tools return `{ ok: true, value }` at the bridge layer
// even when the pack's own envelope is `{ ok: false, message }`. Read the
// effective failure from either shape without changing pluginRuntime.ts.
function effectiveFailure(res: unknown): { failed: boolean; message: string } {
  if (!res || typeof res !== 'object') return { failed: false, message: '' }
  const r = res as { ok?: unknown; message?: unknown; value?: unknown }
  if (r.ok === false) {
    return { failed: true, message: typeof r.message === 'string' ? r.message : '' }
  }
  if (r.ok === true && r.value && typeof r.value === 'object') {
    const v = r.value as { ok?: unknown; message?: unknown }
    if (v.ok === false) {
      return { failed: true, message: typeof v.message === 'string' ? v.message : '' }
    }
  }
  return { failed: false, message: '' }
}
function okTrue(o: Observation) { return o.ok === true }
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(t!)) as Promise<T>
}
function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)) }

function platformGateSkipReason(suite: string): string | null {
  if (process.platform === 'win32') return null
  if (process.env.FATIAO_E2E_ALLOW_POSIX === '1') return null
  return `[${suite}] SKIP: Win32 E2E suite (nothing asserted). Exit 2 = skipped, not a failure, not a pass.`
}

async function main(): Promise<number> {
  const skip = platformGateSkipReason('plugin-stress-e2e')
  if (skip) { console.error(skip); return 2 }

  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-plugin-stress-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)
  mkdirSync(join(dataRoot, 'Generate'), { recursive: true })
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })

  const stressSessionId = `stress-${Date.now()}`
  const stressRunId = `run-${Date.now()}`
  ensureSessionDir(stressSessionId)
  setCurrentAgentSessionId(stressSessionId)
  setCurrentAgentRunId(stressRunId)

  registerE2eHostTools()
  await prepareE2ePluginBundle(dataRoot)

  const hostWin = new BrowserWindow({ show: false, width: 8, height: 8, skipTaskbar: true, webPreferences: { sandbox: true } })
  try { hostWin.setSkipTaskbar(true) } catch { /* ignore */ }

  const listed = listTools().map(t => t.name).sort()
  console.log(`dataRoot=${dataRoot}`)
  console.log(`sessionId=${stressSessionId}`)
  console.log(`tools count=${listed.length}\n${listed.join('\n')}`)

  const seedRoot = join(dataRoot, 'sessions', 'e2e-seed')
  mkdirSync(seedRoot, { recursive: true })
  const notesTxt = join(seedRoot, 'notes.txt')
  const subDir = join(seedRoot, 'sub')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(notesTxt, 'hello fatiao world\nsecond line with MAGIC_TOKEN_42\nthird line\n', 'utf8')
  writeFileSync(join(subDir, 'other.md'), '# other\ncontains MAGIC_TOKEN_42 too\n', 'utf8')
  writeFileSync(join(subDir, 'empty.txt'), '', 'utf8')

  function familyStart() { return results.length }
  function familyEnd(family: string, startIdx: number, notes: string) {
    const slice = results.slice(startIdx)
    const pass = slice.filter(r => r.pass && !r.blocked).length
    const blocked = slice.filter(r => r.blocked).length
    const fail = slice.length - pass - blocked
    addFamilyRow({ family, cases: slice.map(r => `${r.pass ? '✓' : r.blocked ? '⊘' : '✗'} ${r.name}`), pass, fail, blocked, notes })
  }

  // 1) file.search / file.grep
  {
    const s = familyStart()
    await runCase('file.search', {}, okFalse, 'file.search missing query → ok:false')
    await runCase('file.search', { query: '' }, okFalse, 'file.search empty query → ok:false')
    await runCase('file.grep', {}, okFalse, 'file.grep missing query → ok:false')
    await runCase('file.grep', { query: '' }, okFalse, 'file.grep empty query → ok:false')
    await sleep(300)
    await runCase('file.search', { query: 'notes.txt' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length >= 1, 'file.search hit notes.txt')
    await runCase('file.search', { query: '__no_such_file_xyz__' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length === 0, 'file.search miss → empty')
    await runCase('file.grep', { query: 'MAGIC_TOKEN_42' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length >= 1, 'file.grep hit MAGIC_TOKEN_42')
    await runCase('file.grep', { query: '__no_such_token_xyz__' }, o => o.ok && ((o.value as { items?: unknown[] })?.items?.length === 0), 'file.grep miss → empty')

    for (let i = 0; i < 20; i++) {
      const obs = await withTimeout(invokeTool('file.search', { query: 'notes.txt' }), 5000, 'file.search sequential')
        .catch(e => ({ ok: false as const, message: String(e) }))
      results.push({ name: 'file.search.20x.seq', pass: (obs as Observation).ok === true, expect: `seq ${i + 1}/20`, observation: obs as Observation, ms: 0 })
    }
    for (let i = 0; i < 20; i++) {
      const obs = await withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'file.grep sequential')
        .catch(e => ({ ok: false as const, message: String(e) }))
      results.push({ name: 'file.grep.20x.seq', pass: (obs as Observation).ok === true, expect: `seq ${i + 1}/20`, observation: obs as Observation, ms: 0 })
    }
    {
      const conc = await Promise.all(Array.from({ length: 10 }, () =>
        withTimeout(invokeTool('file.search', { query: 'notes.txt' }), 5000, 'file.search conc')
          .catch(e => ({ ok: false as const, message: String(e) }) as Observation)
      ))
      const ok = conc.filter(o => o.ok).length
      results.push({ name: 'file.search.10x.concurrent', pass: ok === 10, expect: '10/10 ok, no crash', observation: { ok: ok === 10, value: { ok, total: 10 } } as Observation, ms: 0 })
    }
    {
      const conc = await Promise.all(Array.from({ length: 10 }, () =>
        withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'file.grep conc')
          .catch(e => ({ ok: false as const, message: String(e) }) as Observation)
      ))
      const ok = conc.filter(o => o.ok).length
      results.push({ name: 'file.grep.10x.concurrent', pass: ok === 10, expect: '10/10 ok', observation: { ok: ok === 10, value: { ok, total: 10 } } as Observation, ms: 0 })
    }
    familyEnd('file.search / file.grep', s, 'seeded sessions/e2e-seed; fff native indexer; no network')
  }

  // 2) browser.* — guards enforced; headless view unavailable → explicit fail-closed
  {
    const s = familyStart()
    await runCase('browser.open', {}, okFalse, 'missing url → ok:false')
    await runCase('browser.open', { url: 'file:///etc/passwd' }, okFalse, 'file:// denied')
    await runCase('browser.open', { url: 'javascript:alert(1)' }, okFalse, 'javascript: denied')
    await runCase('browser.open', { url: 'data:text/html,hi' }, okFalse, 'data: denied')
    await runCase('browser.open', { url: 'ftp://example.com/' }, okFalse, 'ftp:// denied')
    try {
      const probe = await withTimeout(invokeTool('browser.getState', {}), 5000, 'browser.getState probe')
      results.push({ name: 'browser.getState.probe', pass: typeof probe.ok === 'boolean', expect: 'controlled ok boolean', observation: probe, ms: 0 })
    } catch (e) {
      markBlocked('browser.getState.probe', `browser probe threw: ${e instanceof Error ? e.message : String(e)}`, 'controlled fail-closed')
    }
    for (const n of ['browser.open', 'browser.read', 'browser.dom', 'browser.screenshot', 'browser.back', 'browser.forward', 'browser.reload', 'browser.close', 'browser.click', 'browser.type', 'browser.fillCredential', 'browser.listSiteTools', 'browser.callSiteTool']) {
      await runCase(n, {}, o => typeof o.ok === 'boolean', 'malformed/no-network → controlled ok boolean')
    }
    familyEnd('browser.*', s, 'URL guard + fail-closed headless; no navigation/network')
  }

  // 3) bundled plugin packs (real current bundle: computer-use + agent-phone)
  {
    const s = familyStart()
    const instanceDefs = listEnabledPluginToolDefs(dataRoot)
    const names = instanceDefs.map(d => d.name)
    results.push({
      name: 'pluginBundle.registered',
      pass: names.includes('plugin.computer-use.use') && names.includes('plugin.agent-phone.sms') && names.includes('plugin.agent-phone.numbers') && names.includes('plugin.agent-phone.call'),
      expect: 'bundled computer-use + agent-phone tools exposed',
      observation: { ok: true, value: names } as Observation,
      ms: 0,
    })
    const retired = ['plugin.todo.todo', 'plugin.ask.question', 'plugin.knowledge.ask', 'plugin.memory.memory']
    results.push({
      name: 'pluginBundle.retiredAbsent',
      pass: retired.every(n => !names.includes(n)),
      expect: 'no retired/workshop-only pack tools in fresh bundle dataRoot',
      observation: { ok: true, value: { retired } } as Observation,
      ms: 0,
    })
    // Missing action fails BEFORE any driver lookup/download; no network.
    // Native pack tools surface their `{ ok: false, message }` inside the
    // host-seat envelope, so inspect the effective failure.
    const badUseRes = await invokePluginTool(dataRoot, 'plugin.computer-use.use', {}, { id: stressSessionId, runId: stressRunId })
    const badUse = effectiveFailure(badUseRes)
    results.push({
      name: 'plugin.computer-use.use.malformed',
      pass: badUse.failed && /action is required/i.test(badUse.message),
      expect: 'missing action → fail-closed before driver/network',
      observation: { ok: !badUse.failed, message: badUse.failed ? badUse.message : 'unexpected ok' } as Observation,
      ms: 0,
    })
    // Missing native args validate fail-closed via the pack's own error, no upstream call.
    const badSmsRes = await invokePluginTool(dataRoot, 'plugin.agent-phone.sms', {}, { id: stressSessionId, runId: stressRunId })
    const badSms = effectiveFailure(badSmsRes)
    results.push({
      name: 'plugin.agent-phone.sms.malformed',
      pass: badSms.failed && badSms.message.trim().length > 0,
      expect: 'missing action → fail-closed with message without network',
      observation: { ok: !badSms.failed, message: badSms.failed ? badSms.message : 'unexpected ok' } as Observation,
      ms: 0,
    })
    familyEnd('bundled plugin packs', s, 'computer-use + agent-phone loaded from real bundle; malformed calls fail closed')
  }

  // 4) desktop.use host family (no host in headless → fail closed)
  {
    const s = familyStart()
    await runCase('desktop.use', {}, okFalse, 'missing action → schema reject')
    await runCase('desktop.use', { action: 'status' }, o => o.ok === false && /host is unavailable/i.test(o.message ?? ''), 'no host → explicit fail-closed')
    await runCase('desktop.use', { action: 'click', x: -1, y: 0 }, (o) => typeof o.ok === 'boolean', 'invalid bounds controlled')
    familyEnd('desktop.use', s, 'host unavailable in headless; explicit fail-closed, no container spawn')
  }

  // 5) process.kill hard-deny regression
  {
    const s = familyStart()
    await runCase('process.kill', { pid: process.pid }, o => !o.ok && o.fatiaoCode === 'E_ACCESS_DENIED', 'deny self')
    await runCase('process.kill', { pid: process.ppid }, o => !o.ok && o.fatiaoCode === 'E_ACCESS_DENIED', 'deny parent')
    familyEnd('process.kill deny', s, 'hard-deny self/parent preserved')
  }

  // 6) malformed sweep over every registry tool: settle without throw/hang
  {
    const s = familyStart()
    const defs = listTools()
    let bad = 0
    for (const def of defs) {
      for (const args of [{}, { nonsense: true }]) {
        let obs: Observation
        let hung = false
        try {
          obs = await withTimeout(invokeTool(def.name, args), 10000, `${def.name} malformed`)
        } catch (e) {
          obs = { ok: false, message: `caught: ${String(e).slice(0, 180)}` }
          if (/timeout/i.test(obs.message ?? '')) hung = true
        }
        const controlled = typeof obs.ok === 'boolean' && !hung
        if (!controlled) {
          bad++
          console.log(`FAIL sweep ${def.name} args=${JSON.stringify(args)} | ${JSON.stringify(obs).slice(0, 200)}`)
        }
      }
    }
    results.push({
      name: 'sweep.malformed.allTools',
      pass: bad === 0,
      expect: `all ${defs.length} tools settle <10s with ok:boolean on {} and {nonsense:true}`,
      observation: bad === 0 ? { ok: true, value: { total: defs.length } } : { ok: false, message: `${bad} failures` },
      ms: 0,
    })
    familyEnd('robustness sweep (malformed args)', s, 'every registry tool settles without crash/hang; no network')
  }

  // 7) concurrency (20 calls: file.search + file.grep)
  {
    const s = familyStart()
    const proms = [
      ...Array.from({ length: 10 }, () => withTimeout(invokeTool('file.search', { query: 'notes.txt' }), 5000, 'conc search').catch(e => ({ ok: false, message: String(e) } as Observation))),
      ...Array.from({ length: 10 }, () => withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'conc grep').catch(e => ({ ok: false, message: String(e) } as Observation))),
    ]
    const all = await Promise.all(proms)
    const ok = all.filter(o => o.ok).length
    results.push({ name: 'concurrency.20', pass: all.length === 20 && ok >= 18, expect: '20 settle, no crash, ≥18 ok', observation: { ok: all.length === 20 && ok >= 18, value: { ok, total: all.length } } as Observation, ms: 0 })
    familyEnd('concurrency (20 file calls)', s, 'Promise.all 20 local file calls; no network')
  }

  // 8) repeat-until-stable
  {
    const s = familyStart()
    async function runStableBatch(): Promise<boolean[]> {
      return [
        (await invokeTool('file.search', { query: 'notes.txt' })).ok === true,
        (await invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' })).ok === true,
        (await invokeTool('desktop.use', { action: 'status' })).ok === false,
        (await invokeTool('process.kill', { pid: process.pid })).ok === false,
      ]
    }
    const a = await runStableBatch()
    await sleep(120)
    const b = await runStableBatch()
    const identical = a.length === b.length && a.every((v, i) => v === b[i])
    results.push({ name: 'repeatUntilStable', pass: identical, expect: 'two sequential runs identical pass/fail', observation: identical ? { ok: true, value: { a, b } } : { ok: false, message: `a=${JSON.stringify(a)} b=${JSON.stringify(b)}` }, ms: 0 })
    familyEnd('repeat-until-stable', s, 'sequential local batch twice; identical pass/fail')
  }

  setCurrentAgentSessionId(null)
  setCurrentAgentRunId(null)
  try { hostWin.destroy() } catch { /* ignore */ }

  const blockedCount = results.filter(r => r.blocked).length
  const failed = results.filter(r => !r.pass && !r.blocked)
  const report = {
    dataRoot, sessionId: stressSessionId,
    total: results.length, pass: results.filter(r => r.pass).length,
    fail: failed.length, blocked: blockedCount,
    failed: failed.map(f => ({ name: f.name, expect: f.expect, observation: f.observation })),
    blockedList: results.filter(r => r.blocked).map(r => ({ name: r.name, reason: r.blockedReason ?? r.reason ?? 'blocked' })),
    results, familyRows,
  }
  const jsonPath = join(dataRoot, 'plugin-stress-report.json')
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8')
  const outTmpJson = join(tmpdir(), 'fatiao-plugin-stress-report.json')
  writeFileSync(outTmpJson, JSON.stringify(report, null, 2), 'utf8')
  const md = [
    `# Plugin Stress E2E — ${new Date().toISOString()}`,
    `- dataRoot: ${dataRoot}`,
    `- tools registered: ${listed.length}`,
    `- total: ${report.total} pass: ${report.pass} fail: ${report.fail} blocked: ${report.blocked}`,
    ...familyRows.map(r => `| ${r.family} | ${r.pass} | ${r.fail} | ${r.blocked} | ${r.notes} |`),
  ].join('\n')
  const mdPath = join(dataRoot, 'plugins-stress-e2e.md')
  writeFileSync(mdPath, md, 'utf8')

  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} blocked=${report.blocked} total=${report.total} ===`)
  console.log(`report json: ${outTmpJson}`)
  if (failed.length) { console.log('FAILED:'); for (const f of failed) console.log(` - ${f.name}: ${f.expect} | ${JSON.stringify(f.observation).slice(0, 220)}`) }
  return failed.length === 0 ? 0 : 1
}

process.on('uncaughtException', err => console.error('[uncaughtException]', err))
process.on('unhandledRejection', reason => console.error('[unhandledRejection]', reason))
app.whenReady().then(async () => {
  let code = 1
  try { code = await main() } catch (e) { console.error('pluginStressE2e crashed', e); code = 1 }
  finally { app.exit(code) }
})
app.on('window-all-closed', () => { /* keep alive; app.exit in finally */ })
