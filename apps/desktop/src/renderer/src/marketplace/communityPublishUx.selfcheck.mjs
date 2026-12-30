#!/usr/bin/env node
/**
 * communityPublishUx selfcheck — Route A publish modal interaction regressions.
 *
 * why: the publish modal is a long-lived controlled component (MarketPage keeps
 *      it mounted while only toggling `open`), so every async IPC handler must
 *      tolerate cancellation/reopen and metadata changes. This gate mounts the
 *      SHIPPED CommunityPublishModal with real react-dom + antd in linkedom and
 *      drives the user paths that source-only checks cannot see:
 *        1. an existing submission auto-fills `lastPublished.repo` and scanning
 *           must keep that repository name instead of replacing it with the
 *           generic suggested name;
 *        2. switching/editing the package while a scan is in flight cancels the
 *           stale scan response instead of showing a preview for the old package;
 *        3. switching credentials while verification is in flight cancels the
 *           stale verification result instead of labelling the new choice as
 *           the old account;
 *        4. closing and reopening the modal while a publish is in flight must
 *           not paint the old publish result into the fresh modal;
 *        5. a failed publish can be retried immediately and succeeds cleanly;
 *        6. cancelling the quick-add token form clears the typed secret.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/marketplace/communityPublish.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = process.cwd()
const RENDERER = join(ROOT, 'apps/desktop/src/renderer/src')
const NM = join(ROOT, 'node_modules')

if (!process.execArgv.some((a) => a.includes('tsx'))) {
  console.error('run with: node --import tsx apps/desktop/src/renderer/src/marketplace/communityPublishUx.selfcheck.mjs')
  process.exit(1)
}

const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-publish-ux-'))
const SETTINGS_STUB = pathToFileURL(join(stubDir, 'settingsStub.mjs')).href
writeFileSync(
  join(stubDir, 'settingsStub.mjs'),
  'export function useSettings(){ return { settings: { locale: "zh" } } }\n' +
    'export function SettingsProvider(props){ return props.children }\n',
)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../state/SettingsContext' || specifier === './state/SettingsContext') {
      return { url: SETTINGS_STUB, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const { parseHTML } = await import(pathToFileURL(join(NM, 'linkedom/cjs/index.js')).href)
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
globalThis.window = window
globalThis.document = document
try {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true })
} catch {
  // Node exposes navigator as a getter-only global
}
window.location = { protocol: 'file:', href: 'file:///selfcheck', hostname: 'selfcheck' }
globalThis.location = window.location
globalThis.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
window.requestAnimationFrame = globalThis.requestAnimationFrame
for (const key of [
  'ShadowRoot', 'DocumentFragment', 'Document', 'HTMLElement', 'Element', 'Node',
  'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSpanElement', 'HTMLDivElement',
  'HTMLButtonElement', 'HTMLSelectElement', 'SVGElement', 'MutationObserver',
  'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Event', 'FocusEvent', 'CSSStyleSheet',
  'NodeList', 'HTMLCollection', 'HTMLTemplateElement', 'DOMParser', 'XMLSerializer',
  'Image', 'HTMLIFrameElement',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} }
window.localStorage = globalThis.localStorage

const React = await import(pathToFileURL(join(NM, 'react/index.js')).href)
globalThis.React = React
const { createRoot } = await import(pathToFileURL(join(NM, 'react-dom/client.js')).href)
const { App: AntApp } = await import(pathToFileURL(join(NM, 'antd/lib/index.js')).href)
const mod = await import(pathToFileURL(join(RENDERER, 'marketplace/CommunityPublishModal.tsx')).href)
const CommunityPublishModal = mod.default

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout
  for (;;) {
    let settled = false
    try {
      settled = !!predicate()
    } catch {
      settled = false
    }
    if (settled) {
      await sleep(0)
      return true
    }
    if (Date.now() >= deadline) return false
    await sleep(20)
  }
}
const click = (el) => el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
const textOf = (el) => (el.textContent || '').trim()
const bodyText = () => document.body.textContent || ''
const buttonByText = (re) => [...document.querySelectorAll('button')].find((b) => re.test(textOf(b)))
const inputByPlaceholder = (placeholder) =>
  [...document.querySelectorAll('input')].find((i) => i.placeholder === placeholder)
const checkboxByLabel = (needle) => {
  const label = [...document.querySelectorAll('label')].find((l) => textOf(l).includes(needle))
  return label?.querySelector('input[type="checkbox"]') ?? null
}
const toggleCheckbox = (el, checked = true) => {
  el.checked = checked
  click(el)
}
const setInputValue = (el, value) => {
  const propKey = Object.keys(el).find((key) => key.startsWith('__reactProps$'))
  if (propKey && typeof el[propKey]?.onChange === 'function') {
    el[propKey].onChange({ target: { value } })
    return
  }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
}
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const credentialsResponse = (credentials) => ({
  ok: true,
  value: {
    bots: [{ id: 'default', name: 'Default' }],
    credentials,
  },
})
const credential = (id, label, updatedAt = 1) => ({
  botId: 'default',
  botName: 'Default',
  credentialId: id,
  label,
  allowedDomains: ['api.github.com', 'github.com'],
  authScheme: 'bearer',
  updatedAt,
})
const previewValue = (args, over = {}) => ({
  kind: args.kind,
  slug: args.slug,
  packageHash: 'a'.repeat(64),
  topic: 'fatiao-skill',
  suggestedRepoName: `fatiao-skill-${args.slug}`,
  ...(args.repoName ? { targetRepo: args.repoName } : {}),
  files: [{ path: 'SKILL.md', size: 12, sha256: 'b'.repeat(64) }],
  totalBytes: 12,
  strippedFiles: [],
  passed: true,
  blockedFindings: [],
  warnings: [],
  ...over,
})
const publishResultValue = (repoName) => ({
  repo: `octocat/${repoName}`,
  repoUrl: `https://github.com/octocat/${repoName}`,
  branch: 'main',
  commitSha: 'd'.repeat(40),
  topic: 'fatiao-skill',
  topics: ['fatiao-skill'],
  createdRepo: false,
  fileCount: 1,
  publishedAt: '2026-01-01T00:00:00.000Z',
})

let passed = 0
let failed = 0
function check(name, cond, extra) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}${extra ? ` — ${extra}` : ''}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

async function mountModal(apiOverrides) {
  window.api = apiOverrides
  const container = document.getElementById('root')
  const root = createRoot(container)
  let published = 0
  const render = (open) =>
    root.render(
      React.createElement(
        AntApp,
        null,
        React.createElement(CommunityPublishModal, {
          open,
          kind: 'skill',
          activeBotId: 'default',
          onClose: () => {},
          onPublished: () => {
            published++
          },
        }),
      ),
    )
  render(true)
  await waitFor(() => bodyText().length > 0)
  return {
    render,
    text: bodyText,
    published: () => published,
    stop: () => {
      root.unmount()
      document.body.innerHTML = '<div id="root"></div>'
    },
  }
}

async function openSelectOption(selectIndex, optionText) {
  const selects = [...document.querySelectorAll('.ant-select')]
  const target = selects[selectIndex]
  if (!target) return false
  const selector = target.querySelector('.ant-select-selector') ?? target
  selector.dispatchEvent(new window.Event('mousedown', { bubbles: true, cancelable: true }))
  const found = await waitFor(() =>
    [...document.querySelectorAll('.ant-select-item-option')].some((o) => textOf(o).includes(optionText)),
  )
  if (!found) return false
  const option = [...document.querySelectorAll('.ant-select-item-option')].find((o) =>
    textOf(o).includes(optionText),
  )
  click(option)
  await sleep(20)
  return true
}

try {
  // ── 1. Existing submission keeps its lastPublished repository name ─────────
  {
    let previewArgs = null
    let publishArgs = null
    const page = await mountModal({
      market: {
        githubCredentials: async () => credentialsResponse([credential('cred1', 'Token A')]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [
            {
              kind,
              slug: 'myskill',
              name: 'My Skill',
              description: 'Existing skill',
              lastPublished: {
                repo: 'octocat/custom-repo',
                url: 'https://github.com/octocat/custom-repo',
                commitSha: '1'.repeat(40),
                publishedAt: '2026-01-01T00:00:00.000Z',
                topic: 'fatiao-skill',
              },
            },
          ],
        }),
        previewPublish: async (args) => {
          previewArgs = args
          return { ok: true, value: previewValue(args) }
        },
        verifyGitHubCredential: async () => ({ ok: true, value: { valid: true, login: 'octocat' } }),
        publish: async (args) => {
          publishArgs = args
          return { ok: true, value: publishResultValue(args.repoName) }
        },
      },
      botCredentialsCreate: async () => ({ ok: true, value: { id: 'cred-new' } }),
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => !!inputByPlaceholder('仓库名（例如 my-skill-repo）'))
    const repoInput = inputByPlaceholder('仓库名（例如 my-skill-repo）')
    check('(1a) existing submission auto-fills the last published repo name', repoInput?.value === 'custom-repo', repoInput?.value)
    click(buttonByText(/扫描并预览包/))
    await waitFor(() => bodyText().includes('脱敏预览与确认'))
    const repoAfterScan = inputByPlaceholder('仓库名（例如 my-skill-repo）')?.value
    check(
      '(1b) scanning an existing submission keeps custom-repo instead of replacing it with the suggested default',
      repoAfterScan === 'custom-repo',
      `repo=${repoAfterScan} previewRepo=${previewArgs?.repoName}`,
    )
    const confirmBox = checkboxByLabel('我已查看上述文件列表')
    check('(1c) a clean scan renders the confirmation checkbox', !!confirmBox)
    if (confirmBox) {
      toggleCheckbox(confirmBox, true)
      await sleep(20)
      const publishBtn = buttonByText(/发布到 GitHub/)
      click(publishBtn)
      await waitFor(() => !!publishArgs)
      check(
        '(1d) publish sends the existing repository name',
        publishArgs?.repoName === 'custom-repo',
        publishArgs?.repoName,
      )
    }
    page.stop()
  }

  // ── 2. Stale scan response after switching candidate is ignored ───────────
  {
    const pending = []
    const page = await mountModal({
      market: {
        githubCredentials: async () => credentialsResponse([credential('cred1', 'Token A')]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [
            { kind, slug: 'skill-a', name: 'Skill A', description: 'Desc A' },
            { kind, slug: 'skill-b', name: 'Skill B', description: 'Desc B' },
          ],
        }),
        previewPublish: async (args) => {
          const d = deferred()
          pending.push({ args, d })
          return d.promise
        },
        verifyGitHubCredential: async () => ({ ok: true, value: { valid: true, login: 'octocat' } }),
        publish: async (args) => ({ ok: true, value: publishResultValue(args.repoName) }),
      },
      botCredentialsCreate: async () => ({ ok: true, value: { id: 'cred-new' } }),
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => bodyText().includes('Skill A'))
    click(buttonByText(/扫描并预览包/))
    await waitFor(() => pending.length === 1)
    const radios = [...document.querySelectorAll('input[type="radio"]')]
    click(radios[1])
    await waitFor(() => inputByPlaceholder('GitHub 上显示的可选描述')?.value === 'Desc B')
    const scanBtnAfterSwitch = buttonByText(/扫描并预览|正在扫描/)
    check(
      '(2b) switching candidates cancels the in-flight scan spinner immediately',
      !!scanBtnAfterSwitch && /扫描并预览包/.test(textOf(scanBtnAfterSwitch)),
      scanBtnAfterSwitch ? textOf(scanBtnAfterSwitch) : 'missing',
    )
    pending[0].d.resolve({ ok: true, value: previewValue(pending[0].args) })
    await sleep(120)
    check(
      '(2a) stale scan for Skill A does not paint a preview after switching to Skill B',
      !bodyText().includes('脱敏预览与确认'),
      bodyText().slice(-160),
    )
    page.stop()
  }

  // ── 3. Stale verification after switching credentials is ignored ──────────
  {
    const pendingVerify = []
    const page = await mountModal({
      market: {
        githubCredentials: async () =>
          credentialsResponse([
            credential('cred1', 'Token A', 2),
            credential('cred2', 'Token B', 1),
          ]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [{ kind, slug: 'skill-a', name: 'Skill A', description: 'Desc A' }],
        }),
        previewPublish: async (args) => ({ ok: true, value: previewValue(args) }),
        verifyGitHubCredential: async (args) => {
          const d = deferred()
          pendingVerify.push({ args, d })
          return d.promise
        },
        publish: async (args) => ({ ok: true, value: publishResultValue(args.repoName) }),
      },
      botCredentialsCreate: async () => ({ ok: true, value: { id: 'cred-new' } }),
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => bodyText().includes('Token A'))
    click(buttonByText(/验\s*证/))
    await waitFor(() => pendingVerify.length === 1)
    const switched = await openSelectOption(1, 'Token B')
    check('(3a) credential selector switched to Token B while verification is pending', switched)
    pendingVerify[0].d.resolve({ ok: true, value: { valid: true, login: 'account-a' } })
    await sleep(120)
    check(
      '(3b) late verification for Token A does not mark Token B as verified',
      !bodyText().includes('account-a') && !bodyText().includes('已验证为'),
      bodyText().slice(0, 220),
    )
    page.stop()
  }

  // ── 4. Closing/reopening during publish does not paint stale result ────────
  {
    const pendingPublish = []
    const page = await mountModal({
      market: {
        githubCredentials: async () => credentialsResponse([credential('cred1', 'Token A')]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [{ kind, slug: 'skill-a', name: 'Skill A', description: 'Desc A' }],
        }),
        previewPublish: async (args) => ({ ok: true, value: previewValue(args) }),
        verifyGitHubCredential: async () => ({ ok: true, value: { valid: true, login: 'octocat' } }),
        publish: async (args) => {
          const d = deferred()
          pendingPublish.push({ args, d })
          return d.promise
        },
      },
      botCredentialsCreate: async () => ({ ok: true, value: { id: 'cred-new' } }),
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => bodyText().includes('Skill A'))
    click(buttonByText(/扫描并预览包/))
    await waitFor(() => bodyText().includes('脱敏预览与确认'))
    const confirmBox = checkboxByLabel('我已查看上述文件列表')
    toggleCheckbox(confirmBox, true)
    await sleep(20)
    click(buttonByText(/发布到 GitHub/))
    await waitFor(() => pendingPublish.length === 1)
    click(buttonByText(/完\s*成/))
    await sleep(40)
    page.render(false)
    await sleep(40)
    page.render(true)
    await waitFor(() => bodyText().includes('Skill A'))
    pendingPublish[0].d.resolve({ ok: true, value: publishResultValue('custom-repo') })
    await sleep(120)
    check(
      '(4a) late publish success from a closed modal does not show its result after reopen',
      !bodyText().includes('发布结果'),
      bodyText().slice(0, 220),
    )
    const scanBtn = buttonByText(/扫描并预览包/)
    check('(4b) reopened modal is not stuck in publishing state', !!scanBtn && !/正在发布/.test(textOf(scanBtn)))
    page.stop()
  }

  // ── 5. Failed publish can be retried immediately ───────────────────────────
  {
    const publishCalls = []
    const page = await mountModal({
      market: {
        githubCredentials: async () => credentialsResponse([credential('cred1', 'Token A')]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [{ kind, slug: 'skill-a', name: 'Skill A', description: 'Desc A' }],
        }),
        previewPublish: async (args) => ({ ok: true, value: previewValue(args) }),
        verifyGitHubCredential: async () => ({ ok: true, value: { valid: true, login: 'octocat' } }),
        publish: async (args) => {
          publishCalls.push(args)
          if (publishCalls.length === 1) {
            return { ok: false, message: 'GitHub request failed (GET /user): network down', fatiaoCode: 'E_MARKET_GITHUB_NETWORK' }
          }
          return { ok: true, value: publishResultValue(args.repoName) }
        },
      },
      botCredentialsCreate: async () => ({ ok: true, value: { id: 'cred-new' } }),
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => bodyText().includes('Skill A'))
    click(buttonByText(/扫描并预览包/))
    await waitFor(() => bodyText().includes('脱敏预览与确认'))
    const confirmBox = checkboxByLabel('我已查看上述文件列表')
    toggleCheckbox(confirmBox, true)
    await sleep(20)
    click(buttonByText(/发布到 GitHub/))
    await waitFor(() => !!publishCalls.length && bodyText().includes('network down'))
    const retryBtn = buttonByText(/发布到 GitHub/)
    check('(5a) failed publish shows the error and leaves Publish enabled for retry', !!retryBtn && !retryBtn.disabled)
    click(retryBtn)
    await waitFor(() => bodyText().includes('发布结果'))
    check('(5b) retry succeeds and shows the result', publishCalls.length === 2 && bodyText().includes('发布结果'), `calls=${publishCalls.length}`)
    page.stop()
  }

  // ── 6. Cancelling quick-add clears the typed token secret ──────────────────
  {
    const created = []
    const page = await mountModal({
      market: {
        githubCredentials: async () => credentialsResponse([credential('cred1', 'Token A')]),
        publishCandidates: async ({ kind }) => ({
          ok: true,
          value: [{ kind, slug: 'skill-a', name: 'Skill A', description: 'Desc A' }],
        }),
        previewPublish: async (args) => ({ ok: true, value: previewValue(args) }),
        verifyGitHubCredential: async () => ({ ok: true, value: { valid: true, login: 'octocat' } }),
        publish: async (args) => ({ ok: true, value: publishResultValue(args.repoName) }),
      },
      botCredentialsCreate: async (...args) => {
        created.push(args)
        return { ok: true, value: { id: 'cred-new' } }
      },
      marketOpenExternal: async () => ({ ok: true, value: null }),
    })
    await waitFor(() => bodyText().includes('Token A'))
    click(buttonByText(/添加令牌/))
    await waitFor(() => !!document.querySelector('input[type="password"]'))
    const secretInput = document.querySelector('input[type="password"]')
    setInputValue(secretInput, 'gho_secret_should_be_cleared_1234567890')
    await sleep(20)
    check(
      '(6pre) typed secret enables the Save button before cancel',
      buttonByText(/保存到 Bot 凭据/)?.disabled === false,
    )
    click(buttonByText(/取\s*消/))
    await sleep(40)
    click(buttonByText(/添加令牌/))
    await waitFor(() => !!document.querySelector('input[type="password"]'))
    check(
      '(6a) cancelling Add Token clears the typed secret before reopening the form',
      buttonByText(/保存到 Bot 凭据/)?.disabled === true && created.length === 0,
      `saveDisabled=${buttonByText(/保存到 Bot 凭据/)?.disabled} created=${created.length}`,
    )
    page.stop()
  }
} finally {
  try {
    rmSync(stubDir, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
