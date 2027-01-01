/**
 * Selfcheck for canonical sharing model matching + explicit model aliases.
 *
 * Why this gate exists: matching decides which local OAuth model can serve a
 * sharable catalog model. A regression can cross-map tiers/versions or drop
 * runtime-policy aliases. Pure functions only.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/modelMatcher.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  canonicalModelKey,
  isEligibleProviderId,
  matchAllSharableModels,
  matchSharableModels,
  modelsCanonicallyEqual,
} from './modelMatcher.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }

eq(canonicalModelKey('anthropic/claude-sonnet-4.6'), 'claude-sonnet-4-6')
ok(modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-sonnet-4-6'), 'dot/hyphen separators are equivalent')
ok(!modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-opus-4.6'), 'tiers never cross-map')
ok(isEligibleProviderId('deepseek-oauth'))
ok(!isEligibleProviderId('fatiaoai-oauth'), 'fatiaoai-oauth is never eligible (anti-loopback)')

const catalog = [
  { id: 'deepseek-v4', priceUsd: 1 },
  { id: 'claude-sonnet-4.6', priceUsd: 1 },
  { id: 'gemini-4-neon', priceUsd: 1 },
  { id: 'free-model', priceUsd: 0 },
]

// Direct matching + free exclusion.
const direct = matchSharableModels(
  'deepseek-oauth',
  [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
  catalog,
)
eq(direct.length, 1)
eq(direct[0].catalogModelId, 'claude-sonnet-4.6')
eq(direct[0].upstreamModelId, 'claude-sonnet-4-6')
deep(
  matchSharableModels('deepseek-oauth', [{ id: 'free-model', api: 'openai-completions' }], catalog),
  [],
  'zero-priced catalog models are not sharable',
)

// Kimi prefix fallback remains intact.
const kimi = matchSharableModels(
  'kimi-oauth',
  [{ id: 'k2.5', api: 'openai-completions' }],
  [{ id: 'kimi-k2.5', priceUsd: 1 }],
)
eq(kimi[0]?.catalogModelId, 'kimi-k2.5')

// Runtime alias matching (explicit map and per-provider map).
const aliased = matchSharableModels(
  'deepseek-oauth',
  [{ id: 'upstream-alias', api: 'openai-completions' }],
  catalog,
  'openai-completions',
  { 'upstream-alias': 'deepseek-v4' },
)
eq(aliased.length, 1)
eq(aliased[0].catalogModelId, 'deepseek-v4')

const all = matchAllSharableModels(
  [
    { id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'upstream-alias', api: 'openai-completions' }] },
    { id: 'google-antigravity-acp', defaultApi: 'openai-completions', models: [{ id: 'gemini-4-neon-medium', api: 'openai-completions' }] },
  ],
  catalog,
  { 'deepseek-oauth': { 'upstream-alias': 'deepseek-v4' } },
)
eq(all.length, 2)
ok(all.some((m) => m.adapterId === 'deepseek-oauth' && m.catalogModelId === 'deepseek-v4'))
ok(all.some((m) => m.adapterId === 'google-antigravity-acp' && m.catalogModelId === 'gemini-4-neon'))

// Implicit aliases are gone: without an explicit map an alias id never matches.
const noAliases = matchAllSharableModels(
  [{ id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'policy-alias', api: 'openai-completions' }] }],
  catalog,
)
eq(noAliases.length, 0, 'no runtime-policy alias fallback: unmatched upstream id stays unmatched')

// Input modality metadata: adapter + catalog metadata survive matching without
// falsely promoting text/image-only models to audio/video/pdf.
{
  const full = ['text', 'image', 'audio', 'video', 'pdf']
  const geminiCatalog = [
    { id: 'gemini-4-neon', priceUsd: 1, modalities: full },
    { id: 'gemini-4-carbon', priceUsd: 1, modalities: ['text', 'image'] },
    { id: 'gemini-4-hydrogen', priceUsd: 1, modalities: ['text', 'audio'] },
    { id: 'gemini-3-pro', priceUsd: 1 },
  ]
  const geminiModels = [
    { id: 'gemini-4-neon-medium', api: 'openai-completions', input: ['text', 'image'], inputModalities: full },
    { id: 'gemini-4-carbon-medium', api: 'openai-completions', input: ['text', 'image'], inputModalities: full },
    { id: 'gemini-4-hydrogen-medium', api: 'openai-completions', input: ['text', 'image'], inputModalities: full },
    { id: 'gemini-3-pro-medium', api: 'openai-completions', input: ['text', 'image'], inputModalities: full },
  ]
  const geminiMappings = matchSharableModels('google-antigravity-acp', geminiModels, geminiCatalog)
  const geminiById = Object.fromEntries(geminiMappings.map((m) => [m.catalogModelId, m]))
  deep(
    geminiById['gemini-4-neon']?.inputModalities,
    full,
    'Gemini Antigravity mapping keeps full catalog modalities',
  )
  deep(
    geminiById['gemini-4-carbon']?.inputModalities,
    ['text', 'image'],
    'catalog modalities narrow the adapter full set',
  )
  deep(
    geminiById['gemini-4-hydrogen']?.inputModalities,
    ['text', 'audio'],
    'catalog modalities are intersected canonically',
  )
  deep(
    geminiById['gemini-3-pro']?.inputModalities,
    full,
    'absent catalog modalities keep explicitly declared adapter modalities',
  )

  const claudeMappings = matchSharableModels(
    'google-antigravity-acp',
    [{ id: 'claude-opus-5-5-medium', api: 'openai-completions', input: ['text', 'image'], inputModalities: ['text', 'image'] }],
    [{ id: 'claude-opus-5-5', priceUsd: 1, modalities: full }],
  )
  deep(
    claudeMappings[0]?.inputModalities,
    ['text', 'image'],
    'non-Gemini adapter never claims audio/video/pdf',
  )

  const legacyMappings = matchSharableModels(
    'deepseek-oauth',
    [{ id: 'deepseek-v4', api: 'openai-completions', input: ['text'] }],
    [{ id: 'deepseek-v4', priceUsd: 1, modalities: full }],
  )
  deep(
    legacyMappings[0]?.inputModalities,
    ['text'],
    'adapter with only pi-ai input falls back to that text-only list',
  )

  const bareMappings = matchSharableModels(
    'deepseek-oauth',
    [{ id: 'deepseek-v4', api: 'openai-completions' }],
    [{ id: 'deepseek-v4', priceUsd: 1, modalities: full }],
  )
  deep(
    bareMappings[0]?.inputModalities,
    ['text', 'image'],
    'adapter without modality metadata defaults to text/image only',
  )
}

console.log(`modelMatcher.selfcheck: ${n} assertions passed`)
