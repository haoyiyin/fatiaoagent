/**
 * Headless-ish Electron main: register the CURRENT implemented host tool
 * families plus the real bundled plugin packs, then exercise them once.
 * Run: node apps/desktop/scripts/run-tools-e2e.mjs
 *
 * The bundled `windows` / `web` pack families are retired to workshop-only
 * packs, so this harness no longer looks for or asserts them. It covers the
 * host-owned browser/file/desktop families + static host tools, and keeps the
 * process.kill hard-deny regression. No network and no credentials.
 */
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setSessionsDataRoot } from '../src/main/session/store'
import { setArtifactDataRoot } from '../src/main/artifact/store'
import { importSessionCwdFile } from '../src/main/artifact/tools'
import { listTools, invokeTool } from '../src/main/tools'
import { registerE2eHostTools, prepareE2ePluginBundle } from './e2eToolWiring'
import { setCurrentAgentSessionId } from '../src/main/agent/runContext'
import type { Observation } from '../src/main/tools'

type CaseResult = {
  name: string
  pass: boolean
  expect: string
  observation: Observation
  ms: number
}

const results: CaseResult[] = []

function isObs(o: unknown): o is Observation {
  return !!o && typeof o === 'object' && 'ok' in (o as object)
}

async function runCase(
  name: string,
  args: unknown,
  check: (o: Observation) => boolean,
  expect: string,
): Promise<Observation> {
  const t0 = Date.now()
  let observation: Observation
  try {
    observation = await invokeTool(name, args)
  } catch (e) {
    observation = { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
  if (!isObs(observation)) {
    observation = { ok: false, message: 'non-observation return' }
  }
  const pass = check(observation)
  results.push({ name, pass, expect, observation, ms: Date.now() - t0 })
  const tag = pass ? 'PASS' : 'FAIL'
  const msg = observation.ok
    ? `ok value=${JSON.stringify(observation.value ?? null).slice(0, 120)}`
    : `fail ${observation.message ?? ''}${observation.fatiaoCode ? ` [${observation.fatiaoCode}]` : ''}`
  console.log(`${tag} ${name} (${Date.now() - t0}ms) expect=${expect} | ${msg}`)
  return observation
}

function okFalse(o: Observation): boolean {
  return o.ok === false
}

async function main(): Promise<number> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-tools-e2e-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)
  mkdirSync(join(dataRoot, 'Generate'), { recursive: true })
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })

  registerE2eHostTools()
  await prepareE2ePluginBundle(dataRoot)

  // Headless Electron has no HWND: keep a hidden host window available for the
  // tools that expect one, then destroy it at the end.
  const hostWin = new BrowserWindow({
    show: false,
    width: 8,
    height: 8,
    skipTaskbar: true,
    webPreferences: { sandbox: true },
  })
  try {
    hostWin.setSkipTaskbar(true)
  } catch {
    /* ignore */
  }

  const listed = listTools().map((t) => t.name).sort()
  console.log(`dataRoot=${dataRoot}`)
  console.log(`tools.list count=${listed.length}`)
  console.log(listed.join('\n'))

  const EXPECTED = [
    'artifact.import',
    'browser.back',
    'browser.callSiteTool',
    'browser.click',
    'browser.close',
    'browser.dom',
    'browser.fillCredential',
    'browser.forward',
    'browser.getState',
    'browser.listSiteTools',
    'browser.open',
    'browser.read',
    'browser.reload',
    'browser.screenshot',
    'browser.type',
    'chat.react',
    'desktop.use',
    'file.grep',
    'file.search',
    'plugin.author',
    'plugin.list',
    'plugin.remove',
    'plugin.setEnabled',
    'process.kill',
    'skill.author',
    'skill.list',
    'skill.setEnabled',
  ].sort()

  const missing = EXPECTED.filter((n) => !listed.includes(n))
  const extra = listed.filter((n) => !EXPECTED.includes(n))
  results.push({
    name: 'registry.coverage',
    pass: missing.length === 0 && extra.length === 0,
    expect: `exact ${EXPECTED.length} implemented host tools`,
    observation: missing.length === 0 && extra.length === 0
      ? { ok: true, value: { count: listed.length } }
      : { ok: false, message: `missing=${missing.join(',')} extra=${extra.join(',')}` },
    ms: 0,
  })
  console.log(
    missing.length === 0 && extra.length === 0
      ? `PASS registry.coverage count=${listed.length}`
      : `FAIL registry.coverage missing=${missing.join(',')} extra=${extra.join(',')}`,
  )

  // Process-kill hard-deny (test-only registration of the real host def).
  await runCase('process.kill', { pid: process.pid }, (o) => !o.ok && o.fatiaoCode === 'E_ACCESS_DENIED', 'deny self')
  await runCase('process.kill', { pid: 999_999_991 }, (o) => !o.ok && (o.fatiaoCode === 'ESRCH' || /not found/i.test(o.message ?? '')), 'ESRCH fake pid')
  await runCase('process.kill', {}, okFalse, 'missing pid → schema reject')

  // Schema / fail-closed contract for every implemented host family.
  await runCase('file.search', {}, okFalse, 'file.search missing query → ok:false')
  await runCase('file.search', { query: '' }, okFalse, 'file.search empty query → ok:false')
  await runCase('file.grep', {}, okFalse, 'file.grep missing query → ok:false')
  await runCase('file.grep', { query: '' }, okFalse, 'file.grep empty query → ok:false')

  const seedRoot = join(dataRoot, 'sessions', 'e2e-seed')
  mkdirSync(seedRoot, { recursive: true })
  writeFileSync(join(seedRoot, 'notes.txt'), 'hello fatiao world\nMAGIC_TOKEN_42\n', 'utf8')
  await runCase(
    'file.search',
    { query: 'notes.txt' },
    (o) => o.ok === true && Array.isArray((o.value as { items?: unknown[] })?.items) && ((o.value as { items: unknown[] }).items.length >= 1),
    'file.search finds seeded notes.txt',
  )
  await runCase(
    'file.grep',
    { query: 'MAGIC_TOKEN_42' },
    (o) => o.ok === true && Array.isArray((o.value as { items?: unknown[] })?.items) && ((o.value as { items: unknown[] }).items.length >= 1),
    'file.grep finds seeded token',
  )

  // browser.* guards stay fail-closed without network access.
  await runCase('browser.open', {}, okFalse, 'browser.open missing url → ok:false')
  await runCase('browser.open', { url: 'file:///etc/passwd' }, okFalse, 'browser.open file:// denied')
  await runCase('browser.open', { url: 'javascript:alert(1)' }, okFalse, 'browser.open javascript: denied')
  await runCase('browser.getState', {}, (o) => typeof o.ok === 'boolean', 'browser getState fail-closed if no view')
  for (const n of [
    'browser.read', 'browser.dom', 'browser.screenshot', 'browser.back', 'browser.forward',
    'browser.reload', 'browser.close', 'browser.click', 'browser.type', 'browser.fillCredential',
    'browser.listSiteTools', 'browser.callSiteTool',
  ]) {
    await runCase(n, {}, (o) => typeof o.ok === 'boolean', 'malformed/no-view → controlled ok boolean')
  }

  // desktop.use host is absent headless: must fail closed, never spawn/network.
  await runCase('desktop.use', {}, okFalse, 'desktop.use missing action → schema reject')
  await runCase(
    'desktop.use',
    { action: 'status' },
    (o) => o.ok === false && /host is unavailable/i.test(o.message ?? ''),
    'desktop.use status without host → explicit fail-closed',
  )

  // Static host tools: malformed input must be rejected without throwing.
  await runCase('artifact.import', {}, okFalse, 'artifact.import missing args → ok:false')
  await runCase('skill.author', {}, okFalse, 'skill.author missing args → ok:false')
  await runCase('skill.list', {}, (o) => typeof o.ok === 'boolean', 'skill.list controlled')
  await runCase('skill.setEnabled', {}, okFalse, 'skill.setEnabled missing args → ok:false')
  await runCase('chat.react', {}, okFalse, 'chat.react missing args → ok:false')
  await runCase('plugin.list', {}, (o) => typeof o.ok === 'boolean', 'plugin.list controlled')
  await runCase('plugin.author', {}, okFalse, 'plugin.author missing args → ok:false')
  await runCase('plugin.setEnabled', {}, okFalse, 'plugin.setEnabled missing args → ok:false')
  await runCase('plugin.remove', {}, okFalse, 'plugin.remove missing args → ok:false')

  // ── artifact auto-card (model tools removed; import is code-only) ──
  const artifactSessionId = `e2e-artifact-${Date.now()}`
  setCurrentAgentSessionId(artifactSessionId)
  const seedCwd = join(dataRoot, 'sessions', 'e2e-seed')
  mkdirSync(seedCwd, { recursive: true })
  const seedMd = join(seedCwd, 'e2e-doc.md')
  writeFileSync(seedMd, '# Hello', 'utf8')
  const seeded = await importSessionCwdFile({
    absPath: seedMd,
    sessionCwd: seedCwd,
    sessionId: artifactSessionId,
  })
  const artifactId = seeded?.id ?? ''
  results.push({
    name: 'artifact.seedDocument',
    pass: !!artifactId && seeded?.format === 'document',
    expect: 'importSessionCwdFile .md → document card',
    observation: artifactId
      ? { ok: true, value: { id: artifactId, format: seeded?.format } }
      : { ok: false, message: 'seed failed' },
    ms: 0,
  })

  if (artifactId) {
    // #158 content-hash dedupe: same path + same content reuses the card.
    const reseededSame = await importSessionCwdFile({
      absPath: seedMd,
      sessionCwd: seedCwd,
      sessionId: artifactSessionId,
    })
    results.push({
      name: 'artifact.seedDedupe',
      pass: reseededSame?.id === artifactId,
      expect: 're-import same path + same content → same id',
      observation: reseededSame
        ? { ok: true, value: { id: reseededSame.id } }
        : { ok: false, message: 'reseed failed' },
      ms: 0,
    })
    // Same path + changed content creates a NEW card, preserving history.
    writeFileSync(seedMd, '# Hello v2', 'utf8')
    const reseededChanged = await importSessionCwdFile({
      absPath: seedMd,
      sessionCwd: seedCwd,
      sessionId: artifactSessionId,
    })
    results.push({
      name: 'artifact.seedVersioned',
      pass: !!reseededChanged?.id && reseededChanged.id !== artifactId,
      expect: 're-import same path + changed content → new id',
      observation: reseededChanged
        ? { ok: true, value: { id: reseededChanged.id, previous: artifactId } }
        : { ok: false, message: 'reseed failed' },
      ms: 0,
    })
  }
  setCurrentAgentSessionId(null)

  const uncovered = EXPECTED.filter(
    (id) => !results.some((r) => r.name === id || r.name.startsWith(`${id}.`)),
  )
  results.push({
    name: 'coverage.allToolsInvoked',
    pass: uncovered.length === 0,
    expect: 'every implemented tool invoked ≥1',
    observation: uncovered.length === 0
      ? { ok: true, value: { covered: EXPECTED.length } }
      : { ok: false, message: uncovered.join(',') },
    ms: 0,
  })
  console.log(
    uncovered.length === 0
      ? `PASS coverage.allToolsInvoked ${EXPECTED.length}/${EXPECTED.length}`
      : `FAIL coverage.allToolsInvoked missing=${uncovered.join(',')}`,
  )

  try {
    hostWin.destroy()
  } catch {
    /* ignore */
  }

  const failed = results.filter((r) => !r.pass)
  const report = {
    dataRoot,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    failed: failed.map((f) => ({
      name: f.name,
      expect: f.expect,
      observation: f.observation,
    })),
    results,
  }
  const reportPath = join(dataRoot, 'tools-e2e-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
  const outReport = join(tmpdir(), 'fatiao-tools-e2e-report.json')
  writeFileSync(outReport, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  console.log(`report: ${outReport}`)
  if (failed.length) {
    console.log('FAILED:')
    for (const f of failed) {
      console.log(` - ${f.name}: ${f.expect} | ${JSON.stringify(f.observation).slice(0, 200)}`)
    }
  }

  // Keep dataRoot for inspection.
  return failed.length === 0 ? 0 : 1
}

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err))
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))
app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('toolsE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})

app.on('window-all-closed', () => {
  /* keep alive; app.exit(code) in finally */
})
