#!/usr/bin/env node
/**
 * sharingMasterGate selfcheck — the master model-sharing switch may only be
 * turned on when a *logged-in* model provider that actually supports sharing is
 * connected. Why: gating on "FatiaoAI is signed in" or on a cached quota
 * snapshot lets users enable sharing with nothing to share.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/sharingMasterGate.selfcheck.mjs
 */
import assert from 'node:assert/strict'

const { extractCompleteProviderList, hasEligibleConnectedThirdPartyProvider } = await import('./sharingMasterGate.ts')
const { FATIAOAI_OAUTH_PROVIDER_ID, isSharingEligibleProvider } = await import('./quotaRingModel.ts')

let c = 0
function ok(value, message) {
  if (!value) throw new Error(`✗ ${message}`)
  c++
  console.log(`  ok ${message}`)
}

ok(isSharingEligibleProvider('deepseek-oauth') === true, 'deepseek-oauth is a sharing-eligible provider (fixture sanity)')
ok(isSharingEligibleProvider('github-copilot') === false, 'github-copilot is not sharing-eligible (fixture sanity)')

ok(hasEligibleConnectedThirdPartyProvider(null) === false, 'no provider list ⇒ blocked')
ok(hasEligibleConnectedThirdPartyProvider([]) === false, 'empty provider list ⇒ blocked')
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, signedIn: true, status: 'connected' }]) === false,
  'FatiaoAI login alone never unlocks sharing',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'github-copilot', signedIn: true, status: 'connected' }]) === false,
  'a logged-in but unsupported provider never unlocks sharing',
)
ok(
  hasEligibleConnectedThirdPartyProvider([
    { providerId: FATIAOAI_OAUTH_PROVIDER_ID, signedIn: true, status: 'connected' },
    { providerId: 'deepseek-oauth', signedIn: true, status: 'connected' },
  ]) === true,
  'one logged-in supported provider unlocks sharing',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ id: 'deepseek-oauth', signedIn: true }]) === true,
  'accepts the aliased `id` field with signedIn only',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: false, status: 'signed_out' }]) === false,
  'a signed-out supported provider stays blocked',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: false, status: 'connected' }]) === false,
  'a signedIn:false provider never unlocks sharing even when status says connected',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: true, status: 'signed_out' }]) === false,
  'a signedIn:true provider with explicit signed_out status stays blocked',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: true, status: 'expired' }]) === false,
  'an expired supported provider stays blocked',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: true, status: 'action_required' }]) === false,
  'an action_required supported provider stays blocked',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: true, status: 'mystery_state' }]) === false,
  'an unknown explicit status stays blocked (connected/omitted only)',
)
ok(
  hasEligibleConnectedThirdPartyProvider([{ providerId: 'deepseek-oauth', signedIn: true, status: undefined }]) === true,
  'omitted status is the only non-connected status allowed for a signed-in account',
)
ok(
  hasEligibleConnectedThirdPartyProvider([null, undefined, { providerId: '', signedIn: true }]) === false,
  'malformed entries never unlock sharing',
)

ok(extractCompleteProviderList(null) === null, 'null list response is incomplete')
ok(extractCompleteProviderList({ ok: false, message: 'boom' }) === null, 'failed list response is incomplete')
ok(extractCompleteProviderList({ ok: true, value: {} }) === null, 'response without providers array is incomplete')
ok(
  extractCompleteProviderList({ ok: true, value: { providers: [{ providerId: 'deepseek-oauth', signedIn: true, status: 'connected' }, null] } }) === null,
  'list with a malformed entry is incomplete',
)
ok(
  extractCompleteProviderList({ ok: true, value: { providers: [{ providerId: 'deepseek-oauth', status: 'connected' }] } }) === null,
  'list entry missing signedIn is incomplete',
)
ok(
  Array.isArray(extractCompleteProviderList({ ok: true, value: { providers: [{ providerId: 'deepseek-oauth', signedIn: true }] } })),
  'complete list with just the contract fields is accepted',
)
ok(
  (() => {
    const list = extractCompleteProviderList({ ok: true, value: { providers: [{ id: 'deepseek-oauth', signedIn: true }] } })
    return Array.isArray(list) && list.length === 1 && list[0].id === 'deepseek-oauth'
  })(),
  'entry with only the aliased id field is accepted and never misread as empty',
)

console.log(`\nsharingMasterGate: ${c} assertions passed`)
assert.ok(c > 0)
