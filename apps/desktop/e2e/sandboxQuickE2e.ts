// sandbox quick e2e: probe runSandboxedWorker end to end.
// workerHost owns egress — no manual egress proxy here.
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync, readFileSync, existsSync } from 'fs'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')

app.whenReady().then(async () => {
  try {
    // Probe run, not a gate test: skip the auto-approval round-trip.
    if (process.env['FATIAO_TOOL_APPROVAL'] === undefined) process.env['FATIAO_TOOL_APPROVAL'] = '0'
    const { setModelAuthDataRoot } = await import('../src/main/agent/modelAuth')
    const { setSettingsDataRoot } = await import('../src/main/settings/store')
    const { setSessionsDataRoot } = await import('../src/main/session/store')
    const { registerE2eHostTools } = await import('./e2eToolWiring')
    const { registerFamilyToolsForTest } = await import('../src/main/tools/familyTools')
    // Register the implemented host families (worker validates its active list
    // against this registry) plus any bundled family declarations.
    registerE2eHostTools()
    await registerFamilyToolsForTest()
    setModelAuthDataRoot(DR)
    setSettingsDataRoot(DR)
    setSessionsDataRoot(DR)
    process.env['PI_CODING_AGENT_DIR'] = join(DR, 'agent')
    mkdirSync(join(DR, 'workspace'), { recursive: true })

    let rawSettings: any
    try {
      rawSettings = JSON.parse(readFileSync(join(DR, 'settings.json'), 'utf8'))
    } catch { /* probe without settings */ }
    const customs: Array<{ id: string; modelId?: string }> = rawSettings?.customModels ?? []
    const meta =
      customs.find((m) => m.id === rawSettings?.llmProvider) ??
      (customs.length === 1 ? customs[0] : undefined)
    // E2E_PROVIDER / E2E_MODEL win over settings.json, mirroring runAgentE2e,
    // stopQueueE2e and run-e2e-all.mjs.
    const envProvider = process.env['E2E_PROVIDER']
    const envModel = process.env['E2E_MODEL']
    let override: { providerId: string; modelId: string } | undefined
    if (envProvider) {
      override = { providerId: envProvider, modelId: envModel ?? meta?.modelId ?? '' }
    } else if (rawSettings?.llmProvider || meta?.id) {
      override = {
        providerId: (rawSettings?.llmProvider ?? meta?.id) as string,
        modelId: (envModel || meta?.modelId || rawSettings?.llmModel) as string,
      }
    }

    const { runSandboxedWorker } = await import('../src/main/agent/sandbox/workerHost')
    // HITL mirror: ask-user host context on every path; no
    // todo/subagent contexts on the host (the worker runs its own).
      const { beginAskUserRunContext, endAskUserRunContext } = await import('../src/main/agent/askUserUi')
    const onEvent = (e: unknown) => console.log('EVENT', JSON.stringify(e).slice(0, 300))
    const sessionId = 'e2e-sbx-probe'
    const runId = 'e2e-sbx-probe'
    const ac = new AbortController()
    const hardStop = setTimeout(() => { console.log('PROBE TIMEOUT'); ac.abort(); app.exit(1) }, 9 * 60 * 1000)
    beginAskUserRunContext(sessionId, runId, onEvent)
    const result = await runSandboxedWorker('用 bash 执行 echo sandbox-link-ok 并汇报输出（只做这一步，然后结束）。', {
      sessionId,
      runId,
      signal: ac.signal,
      modelOverride: override,
      onEvent,
    })
    endAskUserRunContext(sessionId)
    clearTimeout(hardStop)
    console.log('RESULT', result)
    app.exit(result.ok ? 0 : 1)
  } catch (e) {
    console.error('PROBE CRASH', e instanceof Error ? e.message : String(e))
    app.exit(1)
  }
})
