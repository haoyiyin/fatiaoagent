/**
 * Fail-closed host staging + privacy/secret/manifest scanner for Route A
 * Community Market publishing (local Skill / Plugin / Bot -> public GitHub repo).
 *
 * Electron-free: safe for plain-node selfchecks. Nothing is ever read from the
 * renderer; staging happens in a throwaway temp directory and `cleanup()` removes it.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { MarketError } from './installer'
import {
  findSkillDirBySlug,
  isSafeSlug as isSafeSkillSlug,
  listSkills,
  parseFrontmatter,
} from '../skillsStore'
import {
  isSafeSlug as isSafePluginSlug,
  listPlugins,
  resolvePluginDir,
} from '../pluginsStore'
import {
  parsePluginManifest,
  formatZodIssues,
  type PluginManifest,
} from '../pluginManifest'
import { validateClientJs } from '../validateClientJs'
import { RETIRED_BUNDLED_SLUGS } from '../seedPlugins'
import { getBot, listBots } from '../bots/store'
import { assertSafeBotId } from '../bots/types'
import { redactSecretText } from '../bots/botTools'
import { redactSecrets } from '../agent/traceEvents'
import type {
  MarketKind,
  MarketPublishCandidate,
  MarketPublishFileEntry,
  MarketPublishFinding,
  MarketPublishPreview,
  MarketPublishPreviewArgs,
  MarketPublishedRecord,
} from './types'

export const MARKET_PUBLISHED_RELATIVE = join('agent', 'market-published.json')
export const MAX_PUBLISH_FILES = 500
export const MAX_PUBLISH_FILE_BYTES = 25 * 1024 * 1024
export const MAX_PUBLISH_TOTAL_BYTES = 50 * 1024 * 1024
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024
const README_PREVIEW_MAX_CHARS = 8000

export const LICENSE_CHOICES = ['MIT', 'Apache-2.0', 'GPL-3.0', 'AGPL-3.0'] as const

const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/
const KIND_TOPICS = ['fatiao-skill', 'fatiao-plugin', 'fatiao-bot'] as const
const HOME_FIXTURE_NAMES = new Set([
  'example',
  'me',
  'user',
  'you',
  'test',
  'username',
  'alice',
  'bob',
])

export function topicForKind(kind: MarketKind): 'fatiao-skill' | 'fatiao-plugin' | 'fatiao-bot' {
  if (kind === 'skill') return 'fatiao-skill'
  if (kind === 'plugin') return 'fatiao-plugin'
  return 'fatiao-bot'
}

function normalizeRel(rel: string): string {
  return rel.split(/[\\/]+/).filter(Boolean).join('/')
}

// ── Published map (<dataRoot>/agent/market-published.json) ───────────────────

export function marketPublishedPath(dataRoot: string): string {
  return join(resolve(dataRoot), MARKET_PUBLISHED_RELATIVE)
}

function isPublishedRecord(value: unknown): value is MarketPublishedRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.repo === 'string' &&
    typeof rec.url === 'string' &&
    typeof rec.commitSha === 'string' &&
    typeof rec.publishedAt === 'string' &&
    (rec.topic === 'fatiao-skill' || rec.topic === 'fatiao-plugin' || rec.topic === 'fatiao-bot')
  )
}

export function readMarketPublishedMap(dataRoot: string): Record<string, MarketPublishedRecord> {
  try {
    const file = marketPublishedPath(dataRoot)
    if (!existsSync(file)) return {}
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const obj = raw as Record<string, unknown>
    const source =
      obj['items'] && typeof obj['items'] === 'object' && !Array.isArray(obj['items'])
        ? (obj['items'] as Record<string, unknown>)
        : obj
    const out: Record<string, MarketPublishedRecord> = {}
    for (const [key, val] of Object.entries(source)) {
      if (!/^(?:skill|plugin|bot):/.test(key)) continue
      if (!isPublishedRecord(val)) continue
      out[key] = {
        repo: val.repo,
        url: val.url,
        commitSha: val.commitSha,
        publishedAt: val.publishedAt,
        topic: val.topic,
      }
    }
    return out
  } catch {
    return {}
  }
}

let publishedWriteCounter = 0

export function writeMarketPublishedRecord(
  dataRoot: string,
  kind: MarketKind,
  slug: string,
  record: MarketPublishedRecord,
): void {
  const map = readMarketPublishedMap(dataRoot)
  map[`${kind}:${slug}`] = record
  const file = marketPublishedPath(dataRoot)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${++publishedWriteCounter}`
  try {
    writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
    renameSync(tmp, file)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // best effort
    }
    throw err
  }
}

function recordFor(
  map: Record<string, MarketPublishedRecord>,
  kind: MarketKind,
  slug: string,
): MarketPublishedRecord | undefined {
  return map[`${kind}:${slug}`]
}

export function listPublishCandidates(dataRoot: string, kind: MarketKind): MarketPublishCandidate[] {
  const published = readMarketPublishedMap(dataRoot)
  const out: MarketPublishCandidate[] = []
  if (kind === 'skill') {
    for (const row of listSkills(dataRoot)) {
      const last = recordFor(published, 'skill', row.slug)
      out.push({
        kind: 'skill',
        slug: row.slug,
        name: row.name || row.slug,
        ...(row.description ? { description: row.description } : {}),
        ...(last ? { lastPublished: last } : {}),
      })
    }
  } else if (kind === 'plugin') {
    for (const row of listPlugins(dataRoot)) {
      const last = recordFor(published, 'plugin', row.slug)
      out.push({
        kind: 'plugin',
        slug: row.slug,
        name: row.name || row.slug,
        ...(row.nameEn ? { nameEn: row.nameEn } : {}),
        ...(row.description ? { description: row.description } : {}),
        ...(row.descriptionEn ? { descriptionEn: row.descriptionEn } : {}),
        ...(row.version ? { version: row.version } : {}),
        ...(last ? { lastPublished: last } : {}),
      })
    }
  } else {
    for (const bot of listBots(dataRoot)) {
      const last = recordFor(published, 'bot', bot.id)
      const desc = bot.soul ? redactSecretText(redactSecrets(bot.soul)).trim().slice(0, 240) : ''
      out.push({
        kind: 'bot',
        slug: bot.id,
        name: bot.name,
        ...(desc ? { description: desc } : {}),
        ...(last ? { lastPublished: last } : {}),
      })
    }
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug))
  return out
}

// ── Staging helpers ───────────────────────────────────────────────────────────

const PLUGIN_NEVER_SHIP_NAMES = new Set([
  'disabled.json',
  'uninstalled.json',
  'installed.json',
  '.factory.json',
  'pluginjobs.json',
  '.ds_store',
  'staged.json',
  '.git',
  'node_modules',
  '__pycache__',
])
const PLUGIN_ROOT_ONLY_STRIP = new Set(['config.json', 'data'])
const SECRET_SUFFIXES = ['.pem', '.key', '.p12', '.pfx']

function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) return true
  return SECRET_SUFFIXES.some((suffix) => lower.endsWith(suffix))
}

function isPluginNeverShip(name: string, rel: string, isRoot: boolean): boolean {
  const lower = name.toLowerCase()
  if (PLUGIN_NEVER_SHIP_NAMES.has(lower)) return true
  if (isRoot && PLUGIN_ROOT_ONLY_STRIP.has(lower)) return true
  if (isSecretFileName(name)) return true
  // Defensive: `data/` only at plugin root (nested assets/data is legitimate).
  if (isRoot && rel.toLowerCase() === 'data') return true
  return false
}

function ensureNotSymlink(abs: string, label: string): void {
  let st
  try {
    st = lstatSync(abs)
  } catch {
    throw new MarketError('E_MARKET_PUBLISH_NOT_FOUND', `${label} not found`)
  }
  if (st.isSymbolicLink()) {
    throw new MarketError('E_MARKET_PUBLISH_SYMLINK', `${label} must not be a symlink`)
  }
}

function copyTree(
  srcDir: string,
  destDir: string,
  opts: {
    filter?: (name: string, rel: string, isRoot: boolean) => boolean
    onStrip?: (rel: string) => void
  } = {},
): void {
  ensureNotSymlink(srcDir, 'source directory')
  const walk = (from: string, to: string, rel: string): void => {
    mkdirSync(to, { recursive: true })
    const entries = readdirSync(from, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const ent of entries) {
      const childRel = normalizeRel(rel ? `${rel}/${ent.name}` : ent.name)
      const abs = join(from, ent.name)
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        throw new MarketError('E_MARKET_PUBLISH_SYMLINK', `package contains a symlink: ${childRel}`)
      }
      const isRoot = rel === ''
      if (opts.filter && opts.filter(ent.name, childRel, isRoot)) {
        opts.onStrip?.(childRel)
        continue
      }
      if (st.isDirectory()) {
        walk(abs, join(to, ent.name), childRel)
      } else if (st.isFile()) {
        copyFileSync(abs, join(to, ent.name))
      }
    }
  }
  walk(srcDir, destDir, '')
}

function sanitizeBotPublishAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const avatar = value.trim()
  if (!avatar || avatar.includes('\0') || avatar.includes('..')) return undefined
  if (/^https?:\/\//i.test(avatar)) {
    return avatar.length <= 2048 ? avatar : undefined
  }
  if (avatar.startsWith('file:') || avatar.startsWith('data:')) return undefined
  if (/^[A-Za-z]:[\\/]/.test(avatar)) return undefined
  if (/^[\\/]/.test(avatar)) return undefined
  // Emoji or short non-path preset identifier.
  return avatar.length <= 64 && !/[\\/]/.test(avatar) ? avatar : undefined
}

function sanitizeBotDefaultModelForPublish(
  value: unknown,
): { providerId: string; modelId: string } | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as { providerId?: unknown; modelId?: unknown }
  if (typeof rec.providerId !== 'string' || typeof rec.modelId !== 'string') return null
  const providerId = rec.providerId.trim()
  const modelId = rec.modelId.trim()
  if (!providerId || !modelId || modelId.length > 200) return null
  if (providerId.startsWith('custom_')) return null
  if (/[:/\\]/.test(providerId) || /^sk-|^Bearer|^eyJ/i.test(providerId)) return null
  if (/^sk-|^Bearer|^eyJ/i.test(modelId)) return null
  const redactedModel = redactSecretText(redactSecrets(modelId))
  if (redactedModel !== modelId) return null
  return { providerId, modelId }
}

function redactBotText(text: unknown): string {
  if (typeof text !== 'string' || !text) return ''
  return redactSecretText(redactSecrets(text))
}

function buildBotManifest(dataRoot: string, slug: string): Record<string, unknown> {
  let bot
  try {
    assertSafeBotId(slug)
    bot = getBot(dataRoot, slug)
  } catch {
    bot = undefined
  }
  if (!bot) {
    throw new MarketError('E_MARKET_PUBLISH_NOT_FOUND', `bot not found: ${slug}`)
  }
  const skillRows = listSkills(dataRoot, slug).filter(
    (row) => row.enabled && isSafeSkillSlug(row.slug),
  )
  const pluginRows = listPlugins(dataRoot, slug).filter(
    (row) =>
      row.enabled &&
      isSafePluginSlug(row.slug) &&
      !RETIRED_BUNDLED_SLUGS.has(row.slug),
  )
  const manifest: Record<string, unknown> = {
    version: 1,
    name: redactBotText(bot.name).slice(0, 64) || slug,
    enabledSkills: [...new Set(skillRows.map((r) => r.slug))].sort(),
    enabledPlugins: [...new Set(pluginRows.map((r) => r.slug))].sort(),
  }
  const avatar = sanitizeBotPublishAvatar(bot.avatar)
  if (avatar) manifest.avatar = avatar
  const soul = redactBotText(bot.soul)
  if (soul) manifest.soul = soul
  const defaultModel = sanitizeBotDefaultModelForPublish(bot.defaultModel)
  if (defaultModel) manifest.defaultModel = defaultModel
  return manifest
}

function generateReadme(input: {
  kind: MarketKind
  slug: string
  name: string
  description: string
  topic: string
}): string {
  const safeName = input.name.trim() || input.slug
  const safeDescription = input.description.trim() || `Fatiao Agent ${input.kind} package "${input.slug}".`
  const installHint =
    input.kind === 'bot'
      ? 'Install this Bot from the GitHub repository URL in Fatiao Agent Community Market.'
      : input.kind === 'plugin'
        ? 'Install this Plugin from the GitHub repository URL in Fatiao Agent Community Market.'
        : 'Install this Skill from the GitHub repository URL in Fatiao Agent Community Market.'
  return [
    `# ${safeName}`,
    '',
    safeDescription,
    '',
    `- **Kind**: \`${input.kind}\``,
    `- **Package**: \`${input.slug}\``,
    `- **Discovery topic**: \`${input.topic}\``,
    '',
    '## Install',
    '',
    installHint,
    '',
    '1. Open **Community Market** in Fatiao Agent.',
    '2. Choose **Install from GitHub URL**.',
    '3. Paste this repository URL and confirm the preview.',
    '',
    '## 安装',
    '',
    `在发条 Agent 中打开「社区市场」→「从 GitHub 链接安装」，粘贴本仓库地址并确认预览即可安装该${input.kind === 'skill' ? '技能' : input.kind === 'plugin' ? '插件' : ' Bot'}。`,
    '',
  ].join('\n')
}

function licenseHeader(license: string): string {
  const bodyByLicense: Record<string, string> = {
    MIT: 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, subject to the conditions of the MIT License.',
    'Apache-2.0': 'Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0',
    'GPL-3.0': 'This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.',
    'AGPL-3.0': 'This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.',
  }
  return [
    `${license} License`,
    '',
    'Copyright (c) The package authors',
    '',
    bodyByLicense[license] ?? bodyByLicense.MIT,
    '',
  ].join('\n')
}

function readManifestMeta(
  dataRoot: string,
  kind: MarketKind,
  slug: string,
): { name: string; description: string } {
  if (kind === 'skill') {
    const found = findSkillDirBySlug(dataRoot, slug)
    if (found) {
      try {
        const fm = parseFrontmatter(readFileSync(join(found.path, 'SKILL.md'), 'utf-8'))
        return { name: fm.name || slug, description: fm.description || '' }
      } catch {
        return { name: slug, description: '' }
      }
    }
    return { name: slug, description: '' }
  }
  if (kind === 'plugin') {
    const dir = resolvePluginDir(dataRoot, slug)
    if (dir) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf-8')) as {
          name?: unknown
          description?: unknown
        }
        return {
          name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : slug,
          description: typeof raw.description === 'string' ? raw.description : '',
        }
      } catch {
        return { name: slug, description: '' }
      }
    }
    return { name: slug, description: '' }
  }
  let bot
  try {
    assertSafeBotId(slug)
    bot = getBot(dataRoot, slug)
  } catch {
    bot = undefined
  }
  if (!bot) return { name: slug, description: '' }
  const soul = redactBotText(bot.soul).trim()
  return { name: bot.name || slug, description: soul.slice(0, 400) }
}

// ── File walk / hashing ───────────────────────────────────────────────────────

function listFiles(root: string): string[] {
  const files: string[] = []
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const abs = rel ? join(root, rel) : root
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const ent of entries) {
      const childRel = normalizeRel(rel ? `${rel}/${ent.name}` : ent.name)
      const childAbs = join(root, childRel)
      const st = lstatSync(childAbs)
      if (st.isSymbolicLink()) {
        throw new MarketError('E_MARKET_PUBLISH_SYMLINK', `package contains a symlink: ${childRel}`)
      }
      if (st.isDirectory()) {
        stack.push(childRel)
      } else if (st.isFile()) {
        files.push(childRel)
      }
    }
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function hashFileSync(abs: string): string {
  const hash = createHash('sha256')
  const fd = openSync(abs, 'r')
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let read = 0
    while ((read = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function packageHashForFiles(files: MarketPublishFileEntry[]): string {
  const hash = createHash('sha256')
  for (const f of files) {
    hash.update(`${f.path}\0${f.sha256}\n`, 'utf-8')
  }
  return hash.digest('hex')
}

// ── Privacy / secret scan ─────────────────────────────────────────────────────

type SecretRule = {
  code: string
  name: string
  pattern: RegExp
  skipIfPlaceholder?: boolean
  passCapturedGroup?: boolean
}

const SECRET_RULES: SecretRule[] = [
  {
    code: 'SECRET_PRIVATE_KEY',
    name: 'PEM private key block',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    code: 'SECRET_GITHUB_TOKEN',
    name: 'GitHub token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    code: 'SECRET_GITHUB_TOKEN',
    name: 'GitHub fine-grained token',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'provider API key (sk-)',
    pattern: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'Google API key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'AWS access key id',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'Slack token',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_TELEGRAM_TOKEN',
    name: 'Telegram bot token',
    pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'Twilio account SID',
    pattern: /\bAC[0-9a-f]{32}\b/g,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_API_KEY',
    name: 'Twilio auth token assignment',
    pattern: /(?:twilio[_-]?auth[_-]?token|TWILIO_AUTH_TOKEN)\s*[:=]\s*["']?[a-f0-9]{32}\b/gi,
    skipIfPlaceholder: true,
  },
  {
    code: 'SECRET_BEARER',
    name: 'Bearer token',
    pattern: /\bBearer\s+([A-Za-z0-9._-]{24,})\b/g,
    skipIfPlaceholder: true,
    passCapturedGroup: true,
  },
]

function isPlaceholderSecret(token: string): boolean {
  const t = token.trim()
  if (!t) return true
  if (/^(?:YOUR|REPLACE|CHANGE|EXAMPLE|PLACEHOLDER|DUMMY|FAKE|SAMPLE)[_-]?/i.test(t)) return true
  if (/^\{\{.*\}\}$/.test(t) || /^<.*>$/.test(t)) return true
  if (/^x{3,}$/i.test(t) || /^\.{3,}$/.test(t) || /^[-_*]+$/.test(t)) return true
  if (/^(?:sk-)?(?:xxx+|test|placeholder|example|dummy|fake|sample)[A-Za-z0-9._-]*$/i.test(t)) {
    return true
  }
  if (/(?:\*|•){3,}/.test(t)) return true
  if (new Set(t).size <= 2 && /^[a-z0-9._-]+$/i.test(t)) return true
  return false
}

function maskSecret(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('-----BEGIN')) return 'PEM block'
  const prefix = trimmed.slice(0, 4).replace(/\s+/g, '')
  return `${prefix}… (len=${trimmed.length})`
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

function findingKey(f: MarketPublishFinding): string {
  return `${f.code}|${f.file}|${f.line ?? 0}|${f.detail}`
}

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.gz',
  '.tgz',
  '.tar',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.sqlite',
  '.db',
])

function readTextForScan(abs: string, size: number): string | null {
  if (size > MAX_TEXT_SCAN_BYTES) return null
  if (BINARY_EXTENSIONS.has(extname(abs).toLowerCase())) return null
  let buf: Buffer
  try {
    buf = readFileSync(abs)
  } catch {
    return null
  }
  const probe = buf.subarray(0, Math.min(buf.length, 8192))
  if (probe.includes(0)) return null
  return buf.toString('utf-8')
}

function isForbiddenPackageFile(rel: string): string | null {
  const parts = rel.split('/')
  const base = parts[parts.length - 1] ?? rel
  const lower = base.toLowerCase()
  if (
    lower === 'credentials.enc' ||
    lower === 'auth.json' ||
    lower === 'memory.md' ||
    lower === '.npmrc' ||
    lower === '.netrc' ||
    lower === 'id_rsa' ||
    lower === 'id_ed25519'
  ) {
    return `forbidden file: ${base}`
  }
  if (lower.endsWith('.jsonl')) return `forbidden transcript file: ${base}`
  if (lower.startsWith('.env')) return `forbidden env file: ${base}`
  if (SECRET_SUFFIXES.some((s) => lower.endsWith(s))) return `forbidden key material: ${base}`
  if (rel === 'config.json') return 'forbidden root config.json'
  const first = parts[0]?.toLowerCase()
  if (first === 'data' || first === 'sessions' || first === 'memory') {
    return `forbidden package directory: ${parts[0]}/`
  }
  if (parts.some((p) => p.toLowerCase() === 'sessions' || p.toLowerCase() === 'memory')) {
    return 'forbidden sessions/memory directory'
  }
  return null
}

// ── Admission / manifest validation ───────────────────────────────────────────

function validateAdmission(
  stagedDir: string,
  kind: MarketKind,
  slug: string,
  addBlocked: (finding: MarketPublishFinding) => void,
): void {
  if (kind === 'skill') {
    const skillMd = join(stagedDir, 'SKILL.md')
    if (!existsSync(skillMd) || !statSync(skillMd).isFile()) {
      addBlocked({
        code: 'MANIFEST_MISSING',
        file: 'SKILL.md',
        detail: 'Skill package must contain SKILL.md',
      })
      return
    }
    const fm = parseFrontmatter(readFileSync(skillMd, 'utf-8'))
    if (!fm.name || !isSafeSkillSlug(fm.name)) {
      addBlocked({
        code: 'MANIFEST_INVALID',
        file: 'SKILL.md',
        detail: 'SKILL.md frontmatter name must be a non-empty safe slug',
      })
    }
    if (!fm.description || !fm.description.trim()) {
      addBlocked({
        code: 'MANIFEST_INVALID',
        file: 'SKILL.md',
        detail: 'SKILL.md frontmatter description must be non-empty',
      })
    }
    return
  }

  if (kind === 'plugin') {
    const manifestPath = join(stagedDir, 'plugin.json')
    if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
      addBlocked({
        code: 'MANIFEST_MISSING',
        file: 'plugin.json',
        detail: 'Plugin package must contain plugin.json',
      })
      return
    }
    let manifest: PluginManifest | null = null
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown
      manifest = parsePluginManifest(raw)
    } catch (err) {
      const msg =
        err && typeof err === 'object' && 'issues' in err
          ? formatZodIssues(err as never)
          : err instanceof Error
            ? err.message
            : String(err)
      addBlocked({
        code: 'MANIFEST_INVALID',
        file: 'plugin.json',
        detail: `Invalid plugin.json: ${msg}`.slice(0, 400),
      })
    }
    if (manifest && manifest.id !== slug) {
      addBlocked({
        code: 'MANIFEST_INVALID',
        file: 'plugin.json',
        detail: `plugin.json id "${manifest.id}" does not match slug "${slug}"`,
      })
    }
    const brickFiles = [
      'provider.json',
      'tools.json',
      'ui/client.js',
      'locales.json',
      'hostLocales.json',
    ]
    const hasBrick = brickFiles.some((rel) => {
      const p = join(stagedDir, rel)
      return existsSync(p) && statSync(p).isFile()
    })
    if (!hasBrick) {
      addBlocked({
        code: 'PLUGIN_NO_BRICKS',
        file: 'plugin.json',
        detail: 'Plugin package has no brick file (provider.json, tools.json, ui/client.js, locales.json, hostLocales.json)',
      })
    }
    const clientPath = join(stagedDir, 'ui', 'client.js')
    if (existsSync(clientPath) && statSync(clientPath).isFile()) {
      try {
        validateClientJs(readFileSync(clientPath, 'utf-8'))
      } catch (err) {
        addBlocked({
          code: 'PLUGIN_UI_INVALID',
          file: 'ui/client.js',
          detail: `Invalid ui/client.js: ${err instanceof Error ? err.message : String(err)}`.slice(0, 600),
        })
      }
    }
    if (RETIRED_BUNDLED_SLUGS.has(slug)) {
      addBlocked({
        code: 'PLUGIN_RETIRED_SLUG',
        file: 'plugin.json',
        detail: `Plugin slug "${slug}" is a retired bundled pack and cannot be published as a market plugin`,
      })
    }
    return
  }

  const botJsonPath = join(stagedDir, 'bot.json')
  if (!existsSync(botJsonPath) || !statSync(botJsonPath).isFile()) {
    addBlocked({
      code: 'MANIFEST_MISSING',
      file: 'bot.json',
      detail: 'Bot package must contain bot.json',
    })
    return
  }
  let raw: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(readFileSync(botJsonPath, 'utf-8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>
    }
  } catch {
    raw = null
  }
  if (!raw) {
    addBlocked({
      code: 'MANIFEST_INVALID',
      file: 'bot.json',
      detail: 'bot.json must be a valid JSON object',
    })
    return
  }
  if (raw['version'] !== 1) {
    addBlocked({
      code: 'MANIFEST_INVALID',
      file: 'bot.json',
      detail: 'bot.json version must be 1',
    })
  }
  if (typeof raw['name'] !== 'string' || !raw['name'].trim()) {
    addBlocked({
      code: 'MANIFEST_INVALID',
      file: 'bot.json',
      detail: 'bot.json name must be a non-empty string',
    })
  }
  const avatar = raw['avatar']
  if (typeof avatar === 'string') {
    const a = avatar.trim()
    if (
      a.startsWith('file:') ||
      /^[A-Za-z]:[\\/]/.test(a) ||
      /^[\\/]/.test(a) ||
      a.includes('..')
    ) {
      addBlocked({
        code: 'MANIFEST_INVALID',
        file: 'bot.json',
        detail: 'bot.json avatar must not reference a local file path',
      })
    }
  }
}

// ── Main staging + scan entry ─────────────────────────────────────────────────

export function stageAndScanForPublish(
  dataRoot: string,
  args: MarketPublishPreviewArgs,
): { preview: MarketPublishPreview; stagingDir: string; cleanup: () => void } {
  const kind = args.kind
  if (kind !== 'skill' && kind !== 'plugin' && kind !== 'bot') {
    throw new MarketError('E_MARKET_INVALID_KIND', `unsupported market kind: ${String(kind)}`)
  }
  const slug = String(args.slug ?? '')
  if (kind === 'skill' && !isSafeSkillSlug(slug)) {
    throw new MarketError('E_MARKET_INVALID_SLUG', `invalid skill slug: ${slug}`)
  }
  if (kind === 'plugin' && !isSafePluginSlug(slug)) {
    throw new MarketError('E_MARKET_INVALID_SLUG', `invalid plugin slug: ${slug}`)
  }
  if (kind === 'bot') {
    try {
      assertSafeBotId(slug)
    } catch {
      throw new MarketError('E_MARKET_INVALID_SLUG', `invalid bot slug: ${slug}`)
    }
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-market-publish-'))
  const stagedDir = join(tempRoot, 'pkg')
  const cleanup = (): void => {
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }

  try {
    mkdirSync(stagedDir, { recursive: true })
    let stripped: string[] = []
    let meta = { name: slug, description: '' }

    if (kind === 'skill') {
      const found = findSkillDirBySlug(dataRoot, slug)
      if (!found || !existsSync(join(found.path, 'SKILL.md'))) {
        throw new MarketError('E_MARKET_PUBLISH_NOT_FOUND', `skill not found: ${slug}`)
      }
      copyTree(found.path, stagedDir)
      meta = readManifestMeta(dataRoot, 'skill', slug)
    } else if (kind === 'plugin') {
      const dir = resolvePluginDir(dataRoot, slug)
      if (!dir || !existsSync(dir)) {
        throw new MarketError('E_MARKET_PUBLISH_NOT_FOUND', `plugin not found: ${slug}`)
      }
      const strippedSet: string[] = []
      copyTree(dir, stagedDir, {
        filter: (name, rel, isRoot) => isPluginNeverShip(name, rel, isRoot),
        onStrip: (rel) => strippedSet.push(rel),
      })
      stripped = [...new Set(strippedSet)].sort()
      meta = readManifestMeta(dataRoot, 'plugin', slug)
    } else {
      const manifest = buildBotManifest(dataRoot, slug)
      writeFileSync(join(stagedDir, 'bot.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8')
      meta = readManifestMeta(dataRoot, 'bot', slug)
    }

    const description = (args.description?.trim() || meta.description || '').trim()
    const readmePath = join(stagedDir, 'README.md')
    if (args.generateReadme !== false && !existsSync(readmePath)) {
      const topic = topicForKind(kind)
      const readme = generateReadme({
        kind,
        slug,
        name: meta.name,
        description,
        topic,
      })
      writeFileSync(readmePath, readme, 'utf-8')
    }
    const licenseChoice = args.license
    if (
      typeof licenseChoice === 'string' &&
      (LICENSE_CHOICES as readonly string[]).includes(licenseChoice) &&
      !existsSync(join(stagedDir, 'LICENSE'))
    ) {
      writeFileSync(join(stagedDir, 'LICENSE'), licenseHeader(licenseChoice), 'utf-8')
    }

    // Collect files & sizes.
    const relFiles = listFiles(stagedDir)
    const files: MarketPublishFileEntry[] = []
    let totalBytes = 0
    for (const rel of relFiles) {
      const abs = join(stagedDir, rel)
      const st = lstatSync(abs)
      const size = st.size
      totalBytes += size
      files.push({ path: rel, size, sha256: hashFileSync(abs) })
    }
    const packageHash = packageHashForFiles(files)

    const blockedFindings: MarketPublishFinding[] = []
    const warnings: MarketPublishFinding[] = []
    const seenFindings = new Set<string>()
    const addBlocked = (finding: MarketPublishFinding): void => {
      const key = findingKey(finding)
      if (seenFindings.has(key)) return
      seenFindings.add(key)
      blockedFindings.push(finding)
    }

    if (files.length === 0) {
      addBlocked({
        code: 'EMPTY_PACKAGE',
        file: '',
        detail: 'Package is empty',
      })
    }
    if (files.length > MAX_PUBLISH_FILES) {
      addBlocked({
        code: 'TOO_MANY_FILES',
        file: '',
        detail: `Package has ${files.length} files (max ${MAX_PUBLISH_FILES})`,
      })
    }
    if (totalBytes > MAX_PUBLISH_TOTAL_BYTES) {
      addBlocked({
        code: 'PACKAGE_TOO_LARGE',
        file: '',
        detail: `Package is ${totalBytes} bytes (max ${MAX_PUBLISH_TOTAL_BYTES})`,
      })
    }
    for (const f of files) {
      if (f.size > MAX_PUBLISH_FILE_BYTES) {
        addBlocked({
          code: 'FILE_TOO_LARGE',
          file: f.path,
          detail: `File is ${f.size} bytes (max ${MAX_PUBLISH_FILE_BYTES})`,
        })
      }
    }

    validateAdmission(stagedDir, kind, slug, addBlocked)

    // Forbidden files defense-in-depth.
    for (const f of files) {
      const reason = isForbiddenPackageFile(f.path)
      if (reason) {
        addBlocked({
          code: 'FORBIDDEN_FILE',
          file: f.path,
          detail: reason,
        })
      }
    }

    // Content scans.
    const resolvedDataRoot = resolve(dataRoot)
    const home = homedir()
    const localPathNeedles = [...new Set([String(dataRoot), resolvedDataRoot].filter((s) => s && s.length > 1))]
    const homeNeedle = home && home.length > 1 ? home : ''
    const unixHomeRe = /\/(?:home|Users)\/([A-Za-z0-9._-]+)\//g
    const winHomeRe = /[A-Za-z]:\\+Users\\+([A-Za-z0-9._-]+)\\+/g

    for (const f of files) {
      const abs = join(stagedDir, f.path)
      const text = readTextForScan(abs, f.size)
      if (text === null) continue

      for (const rule of SECRET_RULES) {
        rule.pattern.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = rule.pattern.exec(text)) !== null) {
          const rawMatch = rule.passCapturedGroup ? (m[1] ?? m[0]) : m[0]
          if (rule.skipIfPlaceholder && isPlaceholderSecret(rawMatch)) continue
          const line = lineAt(text, m.index)
          addBlocked({
            code: rule.code,
            file: f.path,
            line,
            detail: `${rule.name} detected (${maskSecret(rawMatch)})`,
          })
          if (rule.pattern.lastIndex === m.index) rule.pattern.lastIndex++
        }
      }

      // Literal dataRoot / homedir leaks.
      for (const [label, needle] of [
        ['data root', localPathNeedles[0] ?? ''],
        ['resolved data root', localPathNeedles[1] ?? ''],
        ['home directory', homeNeedle],
      ] as const) {
        if (!needle) continue
        const idx = text.indexOf(needle)
        if (idx >= 0) {
          addBlocked({
            code: 'LOCAL_PATH_LEAK',
            file: f.path,
            line: lineAt(text, idx),
            detail: `Literal local ${label} path detected in published content`,
          })
        }
      }

      for (const [re, label] of [
        [unixHomeRe, 'Unix home path'],
        [winHomeRe, 'Windows home path'],
      ] as const) {
        re.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(text)) !== null) {
          const user = (m[1] ?? '').toLowerCase()
          if (HOME_FIXTURE_NAMES.has(user)) continue
          const line = lineAt(text, m.index)
          addBlocked({
            code: 'HOME_PATH_LEAK',
            file: f.path,
            line,
            detail: `${label} referencing a personal user directory detected`,
          })
        }
      }
    }

    const topic = topicForKind(kind)
    let suggestedRepoName = `fatiao-${kind}-${slug}`
    if (suggestedRepoName.length > 100) suggestedRepoName = suggestedRepoName.slice(0, 100)
    let targetRepo: string | undefined
    const requestedRepo =
      typeof args.repoName === 'string' && REPO_NAME_RE.test(args.repoName.trim())
        ? args.repoName.trim()
        : undefined
    if (requestedRepo) {
      // No owner prefix here: the publishing account is resolved from the bot's
      // vault credential at publish time (`githubPublish.ts`), and preview must
      // stay a purely local operation with zero network access.
      targetRepo = requestedRepo
    }

    const readmePreviewPath = join(stagedDir, 'README.md')
    let readmePreview: string | undefined
    if (existsSync(readmePreviewPath)) {
      try {
        readmePreview = readFileSync(readmePreviewPath, 'utf-8').slice(0, README_PREVIEW_MAX_CHARS)
      } catch {
        readmePreview = undefined
      }
    }

    const preview: MarketPublishPreview = {
      kind,
      slug,
      packageHash,
      topic,
      suggestedRepoName,
      ...(targetRepo ? { targetRepo } : {}),
      files,
      totalBytes,
      strippedFiles: stripped,
      passed: blockedFindings.length === 0,
      blockedFindings,
      warnings,
      ...(readmePreview !== undefined ? { readmePreview } : {}),
    }
    return { preview, stagingDir: stagedDir, cleanup }
  } catch (err) {
    cleanup()
    if (err instanceof MarketError) throw err
    throw new MarketError(
      'E_MARKET_PUBLISH_STAGING_FAILED',
      err instanceof Error ? err.message : String(err),
    )
  }
}
