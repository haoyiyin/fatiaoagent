#!/usr/bin/env node
/**
 * publishTool selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/publishTool.selfcheck.mjs
 *
 * Pins:
 *   * `market.prepare_publish` preview + this bot's GitHub credential list;
 *   * strict per-bot credential isolation (Bot A never sees or uses Bot B's
 *     credential id) and the missing/ambiguous/auto-select resolution rules;
 *   * the NON-SKIPPABLE mandatory one-time human approval gate in BOTH `auto`
 *     and `skip` permission modes, unattended fail-closed denial, user-deny
 *     blocking, hash-mismatch blocking, and a clean approved upload.
 * Fully offline (mock fetch, sealed vault with an in-memory test sealer).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-publish-tool-'))
const savedEnv = {
  FATIAO_DATA_ROOT: process.env['FATIAO_DATA_ROOT'],
  FATIAO_TOOL_APPROVAL: process.env['FATIAO_TOOL_APPROVAL'],
  FATIAO_APPROVAL_RULES: process.env['FATIAO_APPROVAL_RULES'],
  FATIAO_APPROVAL_MEMORY: process.env['FATIAO_APPROVAL_MEMORY'],
  FATIAO_APPROVAL_GUARDIAN: process.env['FATIAO_APPROVAL_GUARDIAN'],
}
process.env['FATIAO_DATA_ROOT'] = dataRoot
delete process.env['FATIAO_TOOL_APPROVAL']
process.env['FATIAO_APPROVAL_RULES'] = '1'
process.env['FATIAO_APPROVAL_MEMORY'] = '1'
delete process.env['FATIAO_APPROVAL_GUARDIAN']

function writeFile(root, rel, content) {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}
function skillMd(name, description = 'Publishable test skill.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
}
function res(status, body, headers = {}) {
  const lower = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  }
}

let checks = 0
function check(label, cond, detail) {
  assert.ok(cond, `${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  checks++
  console.log(`  ok  ${label}`)
}

const secretBox = await import('../agent/credentials/secretBox.ts')
const vault = await import('../bots/credentials/store.ts')
const botsStore = await import('../bots/store.ts')
const publishTool = await import('./publishTool.ts')
const registry = await import('../tools/registry.ts')
const publishSanitizer = await import('./publishSanitizer.ts')
const ta = await import('../agent/toolApproval.ts')
const ui = await import('../agent/approvalUi.ts')
const guardian = await import('../agent/approvalGuardian.ts')
const policy = await import('../agent/approvalPolicy.ts')
const mem = await import('../agent/approvalMemory.ts')

const TOKEN = 'gho_publish_tool_secret_token_1234567890'
const TOKEN_B = 'gho_bot_b_secret_token_0987654321'

/** Active bot for the tools; selfchecks drive it directly (never a tool arg). */
let activeBotId = 'default'

function resetApproval() {
  ta.__resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  policy.setApprovalPolicyForTest({})
  ui.__resetApprovalUiForTest()
  guardian.setGuardianEvaluatorForTest(null)
  delete process.env['FATIAO_APPROVAL_GUARDIAN']
}
function makeRun(tag, overrides = {}) {
  const sessionId = `s-${tag}`
  const runId = `r-${tag}`
  ta.rememberRunContext(sessionId, runId, {
    cwd: dataRoot,
    approvals: 'auto',
    attended: true,
    ...overrides,
  })
  return { sessionId, runId }
}
function callOf(run, toolName, args) {
  return ta.decideToolCall({ sessionId: run.sessionId, runId: run.runId, toolName, args })
}
function setGuardian(verdict) {
  let calls = 0
  guardian.setGuardianEvaluatorForTest(() => {
    calls++
    return { verdict, reason: 'selfcheck guardian', ms: 1, modelId: 'selfcheck-model', raw: verdict.toUpperCase() }
  })
  return () => calls
}

function seedGitHubCredential(botId, token, label = 'GitHub Token') {
  if (botId !== 'default' && !botsStore.getBot(dataRoot, botId)) {
    botsStore.createBot(dataRoot, { id: botId, name: `Bot ${botId}` })
  }
  return vault.createBotCredential(dataRoot, botId, {
    kind: 'api_key',
    label,
    allowedDomains: ['api.github.com', 'github.com'],
    authScheme: 'bearer',
    apiKey: token,
  }).id
}

try {
  secretBox.setSecretBackendForTest({
    available: () => true,
    encrypt: (plain) => Buffer.from(`SEALED:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (sealed) => {
      const text = sealed.toString('utf8')
      if (!text.startsWith('SEALED:')) throw new Error('not sealed')
      return Buffer.from(text.slice('SEALED:'.length), 'base64').toString('utf8')
    },
  })

  // Per-bot fixtures:
  //   default  → exactly one GitHub credential (+ one non-GitHub key)
  //   bot-b    → its own GitHub credential
  //   bot-two  → two GitHub credentials (ambiguous)
  //   bot-empty→ none
  const defaultCredentialId = seedGitHubCredential('default', TOKEN)
  vault.createBotCredential(dataRoot, 'default', {
    kind: 'api_key',
    label: 'OpenAI key',
    allowedDomains: ['api.openai.com'],
    authScheme: 'bearer',
    apiKey: 'sk-should-never-appear',
  })
  const botBCredentialId = seedGitHubCredential('bot-b', TOKEN_B, 'GitHub Token (bot b)')
  seedGitHubCredential('bot-two', 'gho_bot_two_token_111111', 'GitHub Token one')
  seedGitHubCredential('bot-two', 'gho_bot_two_token_222222', 'GitHub Token two')
  botsStore.createBot(dataRoot, { id: 'bot-empty', name: 'Bot Empty' })

  writeFile(dataRoot, 'agent/skills/pub-skill/SKILL.md', skillMd('pub-skill'))
  writeFile(dataRoot, 'agent/skills/blocked-skill/SKILL.md', skillMd('blocked-skill'))
  writeFile(
    dataRoot,
    'agent/skills/blocked-skill/leak.txt',
    `openai=sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'}\n`,
  )

  // Idempotent registration with an injectable active-bot resolver.
  publishTool.registerMarketPublishTools(() => dataRoot, { getActiveBotId: () => activeBotId })
  publishTool.registerMarketPublishTools(() => dataRoot, { getActiveBotId: () => activeBotId })
  check(
    'registerMarketPublishTools is idempotent and registers both tools',
    Boolean(registry.getTool('market.prepare_publish')) && Boolean(registry.getTool('market.publish')),
  )
  check(
    'tool names exported',
    JSON.stringify(publishTool.MARKET_TOOL_NAMES) === JSON.stringify(['market.prepare_publish', 'market.publish']),
  )
  const schemaParsed = publishTool.PublishSchema.safeParse({
    kind: 'skill',
    slug: 'pub-skill',
    repoName: 'market-skill',
    expectedPackageHash: 'a'.repeat(64),
    botId: 'bot-b',
  })
  check(
    'PublishSchema has no botId field and strips a caller-supplied one',
    !('botId' in publishTool.PublishSchema.shape) &&
      'credentialId' in publishTool.PublishSchema.shape &&
      schemaParsed.success === true &&
      schemaParsed.data.botId === undefined,
    schemaParsed.success ? schemaParsed.data : schemaParsed.error,
  )

  // ──────────────────────────────────────────────────────────────────────
  // 1. prepare_publish preview + per-bot credential listing
  // ──────────────────────────────────────────────────────────────────────
  activeBotId = 'default'
  const beforeTempCount = readdirSync(tmpdir()).filter((n) => n.startsWith('fatiao-market-publish-')).length
  const prep = await registry.invokeTool('market.prepare_publish', {
    kind: 'skill',
    slug: 'pub-skill',
    repoName: 'market-skill',
    license: 'MIT',
  })
  const afterPrepCount = readdirSync(tmpdir()).filter((n) => n.startsWith('fatiao-market-publish-')).length
  check('prepare_publish succeeds', prep.ok === true && prep.value?.preview?.passed === true, prep)
  const preview = prep.value.preview
  check(
    'prepare_publish reports the active bot and its GitHub credential',
    prep.value.botId === 'default' &&
      prep.value.hasGitHubCredential === true &&
      Array.isArray(prep.value.githubCredentials) &&
      prep.value.githubCredentials.length === 1 &&
      prep.value.githubCredentials[0].credentialId === defaultCredentialId &&
      prep.value.githubCredentials[0].botId === 'default' &&
      prep.value.setupHint === undefined,
    prep.value,
  )
  check(
    'prepare_publish never leaks any token or non-GitHub credential',
    !JSON.stringify(prep).includes(TOKEN) &&
      !JSON.stringify(prep).includes(TOKEN_B) &&
      !JSON.stringify(prep).includes('sk-should-never-appear'),
  )
  check('prepare_publish returns preview metadata', preview.kind === 'skill' && preview.slug === 'pub-skill' && preview.topic === 'fatiao-skill' && /^[0-9a-f]{64}$/.test(preview.packageHash) && preview.files.some((f) => f.path === 'README.md') && preview.files.some((f) => f.path === 'LICENSE'), preview)
  check('prepare_publish leaves no temp staging dir behind', afterPrepCount === beforeTempCount, { beforeTempCount, afterPrepCount })
  check(
    'preview targetRepo stays local (no owner, no network)',
    preview.targetRepo === 'market-skill',
    preview.targetRepo,
  )

  // Per-bot isolation on the read surface.
  activeBotId = 'bot-b'
  const prepB = await registry.invokeTool('market.prepare_publish', {
    kind: 'skill',
    slug: 'pub-skill',
    generateReadme: false,
  })
  check(
    "bot-b's prepare lists ONLY bot-b credentials",
    prepB.ok === true &&
      prepB.value.botId === 'bot-b' &&
      prepB.value.githubCredentials.length === 1 &&
      prepB.value.githubCredentials[0].credentialId === botBCredentialId &&
      prepB.value.githubCredentials[0].botId === 'bot-b' &&
      !JSON.stringify(prepB).includes(defaultCredentialId),
    prepB.value,
  )

  activeBotId = 'bot-empty'
  const prepEmpty = await registry.invokeTool('market.prepare_publish', {
    kind: 'skill',
    slug: 'pub-skill',
    generateReadme: false,
  })
  check(
    'bot with no GitHub credential gets hasGitHubCredential=false + vault.requestCredential hint',
    prepEmpty.ok === true &&
      prepEmpty.value.hasGitHubCredential === false &&
      JSON.stringify(prepEmpty.value.githubCredentials) === '[]' &&
      typeof prepEmpty.value.setupHint === 'string' &&
      prepEmpty.value.setupHint.includes('vault.requestCredential') &&
      prepEmpty.value.setupHint.includes('api.github.com'),
    prepEmpty.value,
  )
  activeBotId = 'default'

  const prepBlocked = await registry.invokeTool('market.prepare_publish', {
    kind: 'skill',
    slug: 'blocked-skill',
    generateReadme: false,
  })
  check(
    'prepare_publish surfaces blocked findings for secret leak',
    prepBlocked.ok === true && prepBlocked.value?.preview?.passed === false && prepBlocked.value.preview.blockedFindings.some((f) => f.code === 'SECRET_API_KEY'),
    prepBlocked,
  )
  check(
    'prepare_publish blocked scan does not echo the raw secret',
    !JSON.stringify(prepBlocked).includes(`sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'}`),
  )

  const prepInvalid = await registry.invokeTool('market.prepare_publish', { kind: 'skill' })
  check('prepare_publish schema rejects missing slug', prepInvalid.ok === false)

  const publishArgs = {
    kind: 'skill',
    slug: 'pub-skill',
    repoName: 'market-skill',
    license: 'MIT',
    expectedPackageHash: preview.packageHash,
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2. Mandatory approval in auto mode (even with allowlist/Guardian)
  // ──────────────────────────────────────────────────────────────────────
  {
    resetApproval()
    policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
    const guardianCalls = setGuardian('approve')
    const prompts = []
    ui.setApprovalPromptHandlerForTest((input) => {
      prompts.push(input)
      return { approved: true, outcome: 'approved_once', requestId: 'req-auto', choice: 'once' }
    })
    const run = makeRun('auto', { approvals: 'auto', attended: true })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check(
      'auto mode allows only through explicit user approval (not allowlist/Guardian)',
      decision.allow === true && decision.source === 'user-allow' && prompts.length === 1 && guardianCalls() === 0,
      { decision, prompts: prompts.length, guardianCalls: guardianCalls() },
    )
    const p = prompts[0]
    check(
      'approval prompt title/rule/one-shot constraints are pinned',
      p.title === 'Publish publicly to GitHub Community Market' &&
        p.ruleId === 'market-publish' &&
        p.guardianVerdict === 'skipped' &&
        p.allowSession === false &&
        p.allowPermanent === false,
      p,
    )
    const desc = String(p.description ?? '')
    check(
      'approval description displays kind, slug, repo name, hash and public warning',
      desc.includes('skill') &&
        desc.includes('pub-skill') &&
        desc.includes('market-skill') &&
        desc.includes(preview.packageHash) &&
        desc.includes('published files become publicly visible on GitHub'),
      desc,
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 3. Mandatory approval is NOT bypassed by skip/yolo mode
  // ──────────────────────────────────────────────────────────────────────
  {
    resetApproval()
    const guardianCalls = setGuardian('approve')
    const prompts = []
    ui.setApprovalPromptHandlerForTest((input) => {
      prompts.push(input)
      return { approved: true, outcome: 'approved_once', requestId: 'req-skip', choice: 'once' }
    })
    const run = makeRun('skip', { approvals: 'skip', attended: true })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check(
      'skip mode still requires real human approval (source=user-allow, not yolo)',
      decision.allow === true && decision.source === 'user-allow' && prompts.length === 1 && guardianCalls() === 0,
      decision,
    )
  }
  {
    resetApproval()
    const prompts = []
    ui.setApprovalPromptHandlerForTest((input) => {
      prompts.push(input)
      return { approved: false, outcome: 'denied', requestId: 'req-skip-deny', reason: 'too risky' }
    })
    const run = makeRun('skip-deny', { approvals: 'skip', attended: true })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check(
      'skip mode user denial denies publish (not bypassed)',
      decision.allow === false && decision.source === 'user-deny' && prompts.length === 1 && decision.reason.includes('too risky'),
      decision,
    )
  }

  // Alias tool name `market_publish` is also gated.
  {
    resetApproval()
    const prompts = []
    ui.setApprovalPromptHandlerForTest((input) => {
      prompts.push(input)
      return { approved: true, outcome: 'approved_once', requestId: 'req-alias', choice: 'once' }
    })
    const run = makeRun('alias', { approvals: 'auto', attended: true })
    const decision = await callOf(run, 'market_publish', publishArgs)
    check('market_publish alias is also gated', decision.allow === true && decision.source === 'user-allow' && prompts.length === 1)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 4. Unattended / headless runs fail closed in both modes
  // ──────────────────────────────────────────────────────────────────────
  for (const approvals of ['auto', 'skip']) {
    resetApproval()
    const guardianCalls = setGuardian('approve')
    let promptCalls = 0
    ui.setApprovalPromptHandlerForTest(() => {
      promptCalls++
      return { approved: true, outcome: 'approved_once', requestId: 'req-unattended', choice: 'once' }
    })
    const run = makeRun(`unattended-${approvals}`, { approvals, attended: false })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check(
      `${approvals} unattended market.publish fails closed (source=unattended)`,
      decision.allow === false && decision.source === 'unattended' && /nobody attending/i.test(decision.reason) && promptCalls === 0 && guardianCalls() === 0,
      decision,
    )
  }

  // ──────────────────────────────────────────────────────────────────────
  // 5. Credential resolution: missing / ambiguous / explicit / cross-bot
  // ──────────────────────────────────────────────────────────────────────
  let fetchCalls = 0
  const githubMock = async (url, init = {}) => {
    fetchCalls++
    const path = new URL(String(url)).pathname
    const method = init.method ?? 'GET'
    if (method === 'GET' && path === '/user') {
      return res(200, { login: 'octocat', name: 'Octo Cat' }, { 'x-oauth-scopes': 'repo' })
    }
    if (method === 'GET' && path === '/repos/octocat/market-skill') {
      return res(200, { owner: { login: 'octocat' }, private: false, default_branch: 'main' })
    }
    if (method === 'GET' && path === '/repos/octocat/market-skill/git/ref/heads/main') {
      return res(200, { object: { sha: 'a'.repeat(40) } })
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) return res(201, { sha: `blob-${fetchCalls}` })
    if (method === 'POST' && path.endsWith('/git/trees')) return res(201, { sha: 'tree-1' })
    if (method === 'POST' && path.endsWith('/git/commits')) return res(201, { sha: 'b'.repeat(40) })
    if (method === 'PATCH' && path.endsWith('/git/refs/heads/main')) return res(200, {})
    if (method === 'GET' && path.endsWith('/topics')) return res(200, { names: ['keep-topic'] })
    if (method === 'PUT' && path.endsWith('/topics')) return res(200, { names: JSON.parse(init.body).names })
    return res(404, { message: 'not found' })
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = githubMock

  {
    activeBotId = 'bot-empty'
    const missing = await registry.invokeTool('market.publish', publishArgs)
    check(
      '0 credentials → E_MARKET_GITHUB_CREDENTIAL_MISSING with vault.requestCredential hint',
      missing.ok === false &&
        missing.fatiaoCode === 'E_MARKET_GITHUB_CREDENTIAL_MISSING' &&
        /vault\.requestCredential/.test(missing.message) &&
        /api\.github\.com/.test(missing.message) &&
        fetchCalls === 0,
      { missing, fetchCalls },
    )
  }
  {
    activeBotId = 'bot-two'
    const ambiguous = await registry.invokeTool('market.publish', publishArgs)
    const listed = ambiguous.ok === false ? ambiguous.message : ''
    check(
      '2 credentials without credentialId → E_MARKET_GITHUB_CREDENTIAL_AMBIGUOUS listing ids+labels only',
      ambiguous.ok === false &&
        ambiguous.fatiaoCode === 'E_MARKET_GITHUB_CREDENTIAL_AMBIGUOUS' &&
        listed.includes('GitHub Token one') &&
        listed.includes('GitHub Token two') &&
        !listed.includes('gho_bot_two_token_111111') &&
        !listed.includes('gho_bot_two_token_222222') &&
        fetchCalls === 0,
      { ambiguous, fetchCalls },
    )
  }
  {
    // Cross-bot: bot-b is active but we pass default's credential id.
    activeBotId = 'bot-b'
    const cross = await registry.invokeTool('market.publish', {
      ...publishArgs,
      credentialId: defaultCredentialId,
    })
    check(
      "Bot B cannot publish with Bot A's credentialId (fail-closed, zero HTTP)",
      cross.ok === false && cross.fatiaoCode === 'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND' && fetchCalls === 0,
      { cross, fetchCalls },
    )
    // And a caller-supplied botId is ignored entirely (not part of the schema).
    const spoof = await registry.invokeTool('market.publish', {
      ...publishArgs,
      credentialId: defaultCredentialId,
      botId: 'default',
    })
    check(
      'a caller-supplied botId argument has no effect',
      spoof.ok === false && spoof.fatiaoCode === 'E_MARKET_GITHUB_CREDENTIAL_NOT_FOUND' && fetchCalls === 0,
      { spoof, fetchCalls },
    )
  }
  activeBotId = 'default'

  // ──────────────────────────────────────────────────────────────────────
  // 6. User deny / hash mismatch block any GitHub upload
  // ──────────────────────────────────────────────────────────────────────
  {
    resetApproval()
    ui.setApprovalPromptHandlerForTest(() => ({
      approved: false,
      outcome: 'denied',
      requestId: 'req-deny',
      reason: 'do not publish',
    }))
    const run = makeRun('user-deny', { approvals: 'auto', attended: true })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check('user deny blocks publish before any upload', decision.allow === false && decision.source === 'user-deny' && fetchCalls === 0, { decision, fetchCalls })
  }

  {
    resetApproval()
    ui.setApprovalPromptHandlerForTest(() => ({
      approved: true,
      outcome: 'approved_once',
      requestId: 'req-hash',
      choice: 'once',
    }))
    const run = makeRun('hash', { approvals: 'auto', attended: true })
    const badHashArgs = { ...publishArgs, expectedPackageHash: '0'.repeat(64) }
    const decision = await callOf(run, 'market.publish', badHashArgs)
    check('hash-mismatch scenario still reaches approval gate first', decision.allow === true && decision.source === 'user-allow')
    const result = await registry.invokeTool('market.publish', badHashArgs)
    check(
      'hash mismatch after approval blocks upload with E_MARKET_PUBLISH_HASH_MISMATCH',
      result.ok === false && result.fatiaoCode === 'E_MARKET_PUBLISH_HASH_MISMATCH' && fetchCalls === 0,
      { result, fetchCalls },
    )
  }

  {
    const badSchema = await registry.invokeTool('market.publish', {
      kind: 'skill',
      slug: 'pub-skill',
      repoName: 'market-skill',
      expectedPackageHash: 'not-a-hash',
    })
    check('publish schema rejects malformed expectedPackageHash', badSchema.ok === false && fetchCalls === 0)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 7. Approved clean package auto-selects the single credential and uploads
  // ──────────────────────────────────────────────────────────────────────
  {
    resetApproval()
    const prompts = []
    ui.setApprovalPromptHandlerForTest((input) => {
      prompts.push(input)
      return { approved: true, outcome: 'approved_once', requestId: 'req-upload', choice: 'once' }
    })
    const run = makeRun('upload', { approvals: 'auto', attended: true })
    const decision = await callOf(run, 'market.publish', publishArgs)
    check('approved clean publish gate allows', decision.allow === true && decision.source === 'user-allow' && prompts.length === 1)
    const result = await registry.invokeTool('market.publish', publishArgs)
    check(
      'approved clean package uploads to GitHub using the auto-selected credential',
      result.ok === true &&
        result.value?.repo === 'octocat/market-skill' &&
        result.value?.repoUrl === 'https://github.com/octocat/market-skill' &&
        result.value?.topic === 'fatiao-skill' &&
        Array.isArray(result.value?.topics) &&
        result.value.topics.includes('fatiao-skill') &&
        result.value.topics.includes('keep-topic') &&
        result.value?.createdRepo === false &&
        result.value?.fileCount === preview.files.length,
      result,
    )
    check('upload made network calls and result never exposes token', fetchCalls > 0 && !JSON.stringify(result).includes(TOKEN), { fetchCalls })
    const published = publishSanitizer.readMarketPublishedMap(dataRoot)
    check(
      'upload persists market-published record',
      published['skill:pub-skill']?.commitSha === 'b'.repeat(40) && published['skill:pub-skill']?.topic === 'fatiao-skill',
      published,
    )
  }

  // Explicit credentialId for a multi-credential bot succeeds.
  {
    activeBotId = 'bot-two'
    resetApproval()
    ui.setApprovalPromptHandlerForTest(() => ({
      approved: true,
      outcome: 'approved_once',
      requestId: 'req-explicit',
      choice: 'once',
    }))
    const twoCreds = vault.listBotCredentials(dataRoot, 'bot-two')
    const chosen = twoCreds.find((c) => c.label === 'GitHub Token two')
    const explicit = await registry.invokeTool('market.publish', {
      ...publishArgs,
      credentialId: chosen.id,
    })
    check(
      'explicit credentialId resolves for a multi-credential bot',
      explicit.ok === true && explicit.value?.repo === 'octocat/market-skill' && !JSON.stringify(explicit).includes('gho_bot_two_token_222222'),
      explicit,
    )
    activeBotId = 'default'
  }

  globalThis.fetch = originalFetch
} finally {
  secretBox.setSecretBackendForTest(null)
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

console.log(`\nPASSED (${checks} assertions)`)
