import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative, sep } from 'node:path'
import type {
  MarketKind,
  MarketSafetyReport,
  MarketScanFinding,
  MarketScanFindingKind,
  MarketScanLevel,
} from './types'

const MAX_TEXT_FILE_BYTES = 512 * 1024
const MAX_FINDINGS = 60

const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
])

const PROGRAM_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
  '.msi',
  '.bat',
  '.cmd',
  '.ps1',
  '.app',
])

const INVISIBLE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0001}-\u{E007F}]/u

function escapeInvisible(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const hidden =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff ||
      (code >= 0xe0001 && code <= 0xe007f)
    if (hidden) {
      out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`
    } else {
      out += ch
    }
  }
  return out
}

function truncateText(text: string): string {
  return escapeInvisible(text).slice(0, 140)
}

function walkFiles(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      const abs = join(dir, ent.name)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) visit(abs)
      else if (st.isFile()) files.push(abs)
    }
  }
  visit(root)
  return files
    .map((abs) => ({ abs, rel: relative(root, abs).split(sep).join('/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map((x) => x.rel)
}

function readPluginDeclarations(packageRoot: string): {
  permissions: string[]
  capabilities: string[]
} {
  const manifestPath = join(packageRoot, 'plugin.json')
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { permissions: [], capabilities: [] }
    }
    const obj = raw as Record<string, unknown>
    const permissions = Array.isArray(obj.permissions)
      ? obj.permissions.filter((x): x is string => typeof x === 'string')
      : []
    const capabilities =
      obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)
        ? Object.keys(obj.capabilities as Record<string, unknown>)
        : []
    return { permissions, capabilities }
  } catch {
    return { permissions: [], capabilities: [] }
  }
}

function isSensitiveFile(rel: string): boolean {
  const base = basename(rel)
  if (rel === 'config.json') return true
  if (base === '.env' || base.startsWith('.env.')) return true
  if (base.endsWith('.pem') || base.endsWith('.key')) return true
  if (base === 'id_rsa' || base === 'credentials.enc') return true
  return false
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

function lineTextAt(text: string, index: number): string {
  const start = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1
  const end = text.indexOf('\n', index)
  return text.slice(start, end < 0 ? text.length : end).trim()
}

function addFinding(
  out: MarketScanFinding[],
  seen: Set<string>,
  kind: MarketScanFindingKind,
  level: MarketScanLevel,
  file: string,
  line: number | undefined,
  text: string,
): void {
  const clean = truncateText(text)
  const key = `${kind}:${level}:${file}:${line ?? 0}:${clean}`
  if (seen.has(key)) return
  seen.add(key)
  out.push({
    kind,
    level,
    file,
    ...(line !== undefined ? { line } : {}),
    text: clean,
  })
}

function scanTextFile(
  rel: string,
  text: string,
  out: MarketScanFinding[],
  seen: Set<string>,
): void {
  // hidden: invisible/bidi/tag characters (ignore a leading BOM at byte 0).
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0
    const ch = String.fromCodePoint(cp)
    const isInvisible = INVISIBLE_RE.test(ch)
    if (isInvisible && !(cp === 0xfeff && i === 0)) {
      const line = lineOf(text, i)
      addFinding(out, seen, 'hidden', 'warn', rel, line, lineTextAt(text, i))
    }
    i += ch.length
  }

  // hidden: HTML comments with prompt-injection directives in Markdown.
  if (/\.(md|markdown)$/i.test(rel) || rel.toLowerCase() === 'skill.md') {
    const commentRe = /<!--([\s\S]*?)-->/g
    let m: RegExpExecArray | null
    while ((m = commentRe.exec(text)) !== null) {
      if (/(ignore\s+previous|system\s+prompt|execute|run\s+command|exfiltrate|send\s+to)/i.test(m[1])) {
        addFinding(out, seen, 'hidden', 'warn', rel, lineOf(text, m.index), lineTextAt(text, m.index))
      }
    }
  }

  // download-and-execute shell patterns.
  const downloadPatterns = [
    /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i,
    /\bInvoke-Expression\b/i,
    /\biex\s*(?:\(|\s)/i,
    /\bpowershell(?:\.exe)?\b[^\n]*(?:-enc|-encodedcommand)\b/i,
  ]
  for (const re of downloadPatterns) {
    const m = re.exec(text)
    if (m) addFinding(out, seen, 'download', 'warn', rel, lineOf(text, m.index), lineTextAt(text, m.index))
  }

  // credential store references.
  const credentialRe =
    /(~\/\.ssh|~\/\.aws|credentials\.enc|\.npmrc|(?:\bkeychain\b)|security\s+find-generic-password|(?:^|[^A-Za-z])Cookies(?:[^A-Za-z]|$)|Login Data)/im
  const credMatch = credentialRe.exec(text)
  if (credMatch) {
    addFinding(
      out,
      seen,
      'credentials',
      'warn',
      rel,
      lineOf(text, credMatch.index),
      lineTextAt(text, credMatch.index),
    )
  }

  // bulk process.env or secret env names paired with outbound calls.
  const networkRe = /\b(?:fetch\s*\(|https?\.request\b|axios\b|WebSocket\b)/
  const bulkEnvRe = /(?:Object\.entries|Object\.keys|JSON\.stringify)\s*\(\s*process\.env\s*\)/
  const bulkMatch = bulkEnvRe.exec(text)
  if (bulkMatch) {
    addFinding(out, seen, 'secret', 'warn', rel, lineOf(text, bulkMatch.index), lineTextAt(text, bulkMatch.index))
  } else {
    const envSecretRe =
      /process\.env(?:\.([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)|\[\s*['"]([^'"]*(?:KEY|TOKEN|SECRET|PASSWORD)[^'"]*)['"]\s*\])/i
    const envMatch = envSecretRe.exec(text)
    if (envMatch && networkRe.test(text)) {
      addFinding(
        out,
        seen,
        'secret',
        'warn',
        rel,
        lineOf(text, envMatch.index),
        lineTextAt(text, envMatch.index),
      )
    }
  }

  // outbound network calls in scripts.
  const ext = extname(rel).toLowerCase()
  if (SCRIPT_EXTENSIONS.has(ext)) {
    const netMatch = /\b(?:fetch\s*\(|https?\.request\b|axios\b|WebSocket\b)/.exec(text)
    if (netMatch) {
      addFinding(out, seen, 'network', 'note', rel, lineOf(text, netMatch.index), lineTextAt(text, netMatch.index))
    }
  }
}

export function scanPackageDir(packageRoot: string, kind: MarketKind): MarketSafetyReport {
  const relFiles = walkFiles(packageRoot)
  const packageHash = createHash('sha256')
  const findings: MarketScanFinding[] = []
  const seen = new Set<string>()
  let scannedBytes = 0

  for (const rel of relFiles) {
    const abs = join(packageRoot, ...rel.split('/'))
    let bytes: Buffer
    try {
      bytes = readFileSync(abs)
    } catch {
      continue
    }
    const fileHash = createHash('sha256').update(bytes).digest('hex')
    packageHash.update(rel)
    packageHash.update('\0')
    packageHash.update(fileHash)

    const base = basename(rel)
    const ext = extname(base).toLowerCase()

    if (isSensitiveFile(rel)) {
      addFinding(findings, seen, 'sensitive_file', 'warn', rel, undefined, `sensitive file ${base}`)
    }

    if (PROGRAM_EXTENSIONS.has(ext) || /\.app\/./i.test(rel)) {
      addFinding(findings, seen, 'program', 'warn', rel, undefined, `executable/binary ${base}`)
    }

    if (bytes.length > MAX_TEXT_FILE_BYTES) continue
    if (bytes.includes(0)) continue
    scannedBytes += bytes.length
    scanTextFile(rel, bytes.toString('utf8'), findings, seen)
  }

  const declared = kind === 'plugin' ? readPluginDeclarations(packageRoot) : { permissions: [], capabilities: [] }
  findings.sort((a, b) => {
    const aw = a.level === 'warn' ? 0 : 1
    const bw = b.level === 'warn' ? 0 : 1
    if (aw !== bw) return aw - bw
    if (a.file !== b.file) return a.file.localeCompare(b.file)
    return (a.line ?? 0) - (b.line ?? 0)
  })
  const capped = findings.slice(0, MAX_FINDINGS)

  const risk: MarketSafetyReport['risk'] = capped.some((f) => f.level === 'warn')
    ? 'warn'
    : capped.length > 0 || declared.permissions.length > 0 || declared.capabilities.length > 0
      ? 'note'
      : 'clean'

  return {
    risk,
    packageHash: packageHash.digest('hex'),
    findings: capped,
    permissions: declared.permissions,
    capabilities: declared.capabilities,
    fileCount: relFiles.length,
    scannedBytes,
  }
}

