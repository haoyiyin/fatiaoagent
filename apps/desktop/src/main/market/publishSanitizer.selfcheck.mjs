#!/usr/bin/env node
/**
 * publishSanitizer selfcheck — run:
 *   node --import tsx apps/desktop/src/main/market/publishSanitizer.selfcheck.mjs
 *
 * Pins host staging, deterministic packageHash, manifest admission checks,
 * plugin config/data stripping, forbidden-file defense, secret/path leak
 * blocking (with redacted details), bot soul redaction, and zero memory/session
 * inclusion. Fully offline.
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const roots = []
function makeRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-sanitizer-${label}-`))
  roots.push(dir)
  return dir
}
function writeFile(root, rel, content) {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}
function skillMd(name, description = 'A clean test skill.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody text.\n`
}
function pluginManifest(id, extra = {}) {
  return JSON.stringify(
    {
      id,
      name: id.replace(/-/g, ' '),
      description: 'Test plugin description',
      version: '1.0.0',
      api: 2,
      ...extra,
    },
    null,
    2,
  )
}
function makeSkill(root, slug, extraFiles = {}) {
  writeFile(root, `agent/skills/${slug}/SKILL.md`, skillMd(slug))
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFile(root, `agent/skills/${slug}/${rel}`, content)
  }
}
function makePlugin(root, slug, opts = {}) {
  writeFile(
    root,
    `agent/plugins/${slug}/plugin.json`,
    opts.manifest ?? pluginManifest(slug, { bricks: ['tools'] }),
  )
  if (opts.tools !== false) writeFile(root, `agent/plugins/${slug}/tools.json`, '[]\n')
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    writeFile(root, `agent/plugins/${slug}/${rel}`, content)
  }
}

let checks = 0
function check(label, cond, detail) {
  assert.ok(cond, `${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  checks++
  console.log(`  ok  ${label}`)
}
function stageOnce(root, args) {
  const staged = stageAndScanForPublish(root, args)
  return staged
}

const { stageAndScanForPublish, listPublishCandidates, readMarketPublishedMap, writeMarketPublishedRecord } =
  await import('./publishSanitizer.ts')

try {
  // ──────────────────────────────────────────────────────────────────────
  // 1. Clean skill + deterministic hash + generated README/LICENSE
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('skills')
    makeSkill(root, 'clean-skill', { 'references/guide.md': '# Guide\n\nHello world.\n' })
    const first = stageOnce(root, { kind: 'skill', slug: 'clean-skill', generateReadme: false })
    const preview = first.preview
    check('clean skill passes scan', preview.passed === true && preview.blockedFindings.length === 0, preview.blockedFindings)
    check('clean skill topic = fatiao-skill', preview.topic === 'fatiao-skill')
    check('packageHash is 64 lowercase hex', /^[0-9a-f]{64}$/.test(preview.packageHash), preview.packageHash)
    check('files list includes SKILL.md and guide', preview.files.map((f) => f.path).join(',') === 'SKILL.md,references/guide.md', preview.files)
    check('files have size and sha256', preview.files.every((f) => f.size > 0 && /^[0-9a-f]{64}$/.test(f.sha256)))
    check('totalBytes matches sum', preview.totalBytes === preview.files.reduce((a, f) => a + f.size, 0))
    check('stagingDir exists until cleanup', existsSync(first.stagingDir) && existsSync(join(first.stagingDir, 'SKILL.md')))
    const hash1 = preview.packageHash
    first.cleanup()
    check('cleanup removes staging dir', !existsSync(first.stagingDir))

    const second = stageOnce(root, { kind: 'skill', slug: 'clean-skill', generateReadme: false })
    check('packageHash is deterministic across runs', second.preview.packageHash === hash1)
    second.cleanup()

    const withDocs = stageOnce(root, {
      kind: 'skill',
      slug: 'clean-skill',
      description: 'A documented skill',
      license: 'MIT',
    })
    const docPaths = withDocs.preview.files.map((f) => f.path)
    check(
      'README.md and LICENSE generated when requested',
      docPaths.includes('README.md') && docPaths.includes('LICENSE'),
      docPaths,
    )
    const readme = readFileSync(join(withDocs.stagingDir, 'README.md'), 'utf-8')
    check(
      'README includes name, description, topic and install instructions',
      readme.includes('clean-skill') && readme.includes('A documented skill') && readme.includes('fatiao-skill') && /Install/i.test(readme) && readme.includes('Community Market'),
      readme,
    )
    check('README preview is exposed', withDocs.preview.readmePreview?.includes('fatiao-skill') === true)
    const license = readFileSync(join(withDocs.stagingDir, 'LICENSE'), 'utf-8')
    check('LICENSE file is clean standard header (no local path/email)', /MIT License/.test(license) && !/@/.test(license) && !license.includes(root))
    withDocs.cleanup()

    const noReadme = stageOnce(root, { kind: 'skill', slug: 'clean-skill', generateReadme: false })
    check('generateReadme:false does not add README', !noReadme.preview.files.some((f) => f.path === 'README.md'))
    noReadme.cleanup()
  }

  // ──────────────────────────────────────────────────────────────────────
  // 2. Secret/token/private key blocking + redacted details + placeholders
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('secrets')
    const openai = `sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'}`
    const github = `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`
    const telegram = `123456789:${'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi'}`
    const bearer = `Bearer ${'abcdefghijklmnopqrstuvwxyz1234'}`
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfakefake\n-----END RSA PRIVATE KEY-----\n'
    makeSkill(root, 'secret-skill', {
      'notes/leak.txt': [
        `openai=${openai}`,
        `github=${github}`,
        `tg=${telegram}`,
        `auth=${bearer}`,
        pem,
      ].join('\n'),
    })
    const staged = stageOnce(root, { kind: 'skill', slug: 'secret-skill', generateReadme: false })
    const p = staged.preview
    check('secret skill is blocked', p.passed === false && p.blockedFindings.length >= 5, p.blockedFindings)
    const codes = new Set(p.blockedFindings.map((f) => f.code))
    check('detects OpenAI/provider key', codes.has('SECRET_API_KEY'))
    check('detects GitHub token', codes.has('SECRET_GITHUB_TOKEN'))
    check('detects Telegram bot token', codes.has('SECRET_TELEGRAM_TOKEN'))
    check('detects generic Bearer token', codes.has('SECRET_BEARER'))
    check('detects PEM private key', codes.has('SECRET_PRIVATE_KEY'))
    const allDetail = p.blockedFindings.map((f) => `${f.detail} ${f.file}`).join(' ')
    check(
      'secret details never echo raw leaked values',
      !allDetail.includes(openai) &&
        !allDetail.includes(github) &&
        !allDetail.includes(telegram) &&
        !allDetail.includes('abcdefghijklmnopqrstuvwxyz1234') &&
        !allDetail.includes('MIIEfakefake'),
      allDetail,
    )
    check('secret findings carry file + line', p.blockedFindings.some((f) => f.file === 'notes/leak.txt' && typeof f.line === 'number'))
    staged.cleanup()

    makeSkill(root, 'placeholder-skill', {
      'notes/safe.txt': [
        'Bearer YOUR_TOKEN_1234567890abcdefgh',
        `sk-test-${'1234567890abcdefgh'}`,
        'Bearer {{TOKEN}}',
        'sk-xxx not a real key',
        '/Users/alice/example.md',
        'C:\\Users\\bob\\Desktop\\file.txt',
      ].join('\n'),
    })
    const ok = stageOnce(root, { kind: 'skill', slug: 'placeholder-skill', generateReadme: false })
    check('obvious placeholder tokens and fixture home paths are not blocked', ok.preview.passed === true, ok.preview.blockedFindings)
    ok.cleanup()
  }

  // ──────────────────────────────────────────────────────────────────────
  // 3. Local dataRoot / personal home path leaks
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('paths')
    makeSkill(root, 'path-skill', {
      'notes/paths.md': [
        `data lives at ${root}/agent/skills`,
        ['/', 'Users', '/actualperson/Documents/report.pdf'].join(''),
        ['/', 'home', '/actualperson/work/file.txt'].join(''),
        ['C:', 'Users', 'actualperson', 'Desktop', 'x.txt'].join('\\'),
      ].join('\n'),
    })
    const staged = stageOnce(root, { kind: 'skill', slug: 'path-skill', generateReadme: false })
    const p = staged.preview
    check('path leak skill is blocked', p.passed === false, p.blockedFindings)
    const codes = new Set(p.blockedFindings.map((f) => f.code))
    check('detects literal dataRoot leak', codes.has('LOCAL_PATH_LEAK'))
    check('detects Unix and Windows personal home leaks', codes.has('HOME_PATH_LEAK') && p.blockedFindings.filter((f) => f.code === 'HOME_PATH_LEAK').length >= 3, p.blockedFindings)
    check('path leak detail does not leak actual home dir text', !p.blockedFindings.every((f) => false) && !p.blockedFindings.some((f) => f.detail.includes('actualperson')))
    staged.cleanup()
  }

  // ──────────────────────────────────────────────────────────────────────
  // 4. Plugin staging strip + forbidden files + manifest/UI validation
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('plugins')
    makePlugin(root, 'clean-plugin', {
      files: { 'assets/icon.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]) },
    })
    const clean = stageOnce(root, { kind: 'plugin', slug: 'clean-plugin', generateReadme: false })
    check('clean plugin with binary asset passes', clean.preview.passed === true && clean.preview.topic === 'fatiao-plugin', clean.preview.blockedFindings)
    check('plugin package includes binary asset', clean.preview.files.some((f) => f.path === 'assets/icon.png'))
    clean.cleanup()

    makePlugin(root, 'dirty-plugin', {
      files: {
        'config.json': JSON.stringify({ apiKey: 'local-only' }),
        'data/memory.db': 'local state',
        '.env': 'SECRET_LOCAL=1',
        'nested/.env.local': 'SECRET_LOCAL=2',
        'nested/key.pem': 'pem',
        'nested/cert.key': 'key',
        'disabled.json': '[]',
        'STAGED.json': '{}',
        '.DS_Store': 'x',
        'node_modules/pkg/index.js': 'module.exports=1',
        '.git/config': '[core]',
        '__pycache__/x.pyc': 'pyc',
      },
    })
    const dirty = stageOnce(root, { kind: 'plugin', slug: 'dirty-plugin', generateReadme: false })
    const stripped = new Set(dirty.preview.strippedFiles)
    for (const expected of [
      'config.json',
      'data',
      '.env',
      'nested/.env.local',
      'nested/key.pem',
      'nested/cert.key',
      'disabled.json',
      'STAGED.json',
      '.DS_Store',
      'node_modules',
      '.git',
      '__pycache__',
    ]) {
      check(`plugin strips ${expected}`, stripped.has(expected), dirty.preview.strippedFiles)
    }
    const dirtyPaths = dirty.preview.files.map((f) => f.path)
    check(
      'stripped plugin files are absent from final package',
      dirty.preview.passed === true &&
        !dirtyPaths.some((p) => p === 'config.json' || p.startsWith('data/') || p.includes('.env') || p.endsWith('.pem') || p.endsWith('.key') || p.includes('node_modules') || p.includes('.git') || p.includes('__pycache__')),
      { passed: dirty.preview.passed, paths: dirtyPaths, findings: dirty.preview.blockedFindings },
    )
    dirty.cleanup()

    makeSkill(root, 'forbidden-skill', {
      'credentials.enc': 'v1:abc',
      'auth.json': '{}',
      'MEMORY.md': '# memory',
      'transcript.jsonl': '{}\n',
      '.npmrc': '//registry',
      '.netrc': 'machine',
      'id_rsa': 'not-a-key',
      'id_ed25519': 'not-a-key',
      '.env': 'X=1',
      'sessions/note.txt': 'session',
      'memory/note.md': 'mem',
    })
    const forbidden = stageOnce(root, { kind: 'skill', slug: 'forbidden-skill', generateReadme: false })
    check('forbidden files block publishing', forbidden.preview.passed === false && forbidden.preview.blockedFindings.filter((f) => f.code === 'FORBIDDEN_FILE').length >= 8, forbidden.preview.blockedFindings)
    forbidden.cleanup()

    makePlugin(root, 'bad-plugin', {
      manifest: JSON.stringify({ id: 'bad-plugin', name: 'Bad', version: 'not-semver', api: 1 }),
      tools: false,
    })
    makePlugin(root, 'bad-ui', {
      manifest: pluginManifest('bad-ui', { bricks: ['ui'] }),
      tools: false,
      files: { 'ui/client.js': 'return (;' },
    })
    makePlugin(root, 'empty-plugin', {
      manifest: pluginManifest('empty-plugin', { bricks: ['tools'] }),
      tools: false,
    })
    makeSkill(root, 'bad-skill')
    writeFile(root, 'agent/skills/bad-skill/SKILL.md', '---\nname: Bad Name!\ndescription: \n---\nbody\n')

    for (const [slug, expectedCode] of [
      ['bad-plugin', 'MANIFEST_INVALID'],
      ['bad-ui', 'PLUGIN_UI_INVALID'],
      ['empty-plugin', 'PLUGIN_NO_BRICKS'],
      ['bad-skill', 'MANIFEST_INVALID'],
    ]) {
      const kind = slug.includes('plugin') || slug === 'bad-ui' ? 'plugin' : 'skill'
      const st = stageOnce(root, { kind, slug, generateReadme: false })
      check(
        `invalid ${slug} blocked with ${expectedCode}`,
        st.preview.passed === false && st.preview.blockedFindings.some((f) => f.code === expectedCode),
        st.preview.blockedFindings,
      )
      st.cleanup()
    }

    makeSkill(root, 'symlink-skill')
    symlinkSync('/etc/hosts', join(root, 'agent/skills/symlink-skill/link.txt'))
    let symlinkCode = ''
    try {
      const st = stageOnce(root, { kind: 'skill', slug: 'symlink-skill', generateReadme: false })
      st.cleanup()
    } catch (err) {
      symlinkCode = err?.fatiaoCode ?? ''
    }
    check('symlinks are refused during staging', symlinkCode === 'E_MARKET_PUBLISH_SYMLINK', symlinkCode)
  }

  // ──────────────────────────────────────────────────────────────────────
  // 5. Bot export: soul redaction, avatar/custom model drop, no memory/session
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('bot')
    const botSecretOpenai = `sk-proj-${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4'}`
    const botSecretGithub = `ghp_${'zyxwvutsrqponmlkjihgfedcba9876543210'}`
    mkdirSync(join(root, 'bots'), { recursive: true })
    writeFileSync(
      join(root, 'bots', 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'clean-bot',
            name: 'Clean Bot',
            avatar: ['/', 'Users', '/actualuser/Pictures/avatar.png'].join(''),
            soul: `Helpful assistant. api ${botSecretOpenai} and ${botSecretGithub}`,
            defaultModel: { providerId: 'custom_local', modelId: 'local-model' },
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      }),
      'utf-8',
    )
    makeSkill(root, 'unused')
    writeFile(root, 'bots/clean-bot/skills/bot-skill/SKILL.md', skillMd('bot-skill'))
    makePlugin(root, 'bot-plugin')
    makePlugin(root, 'models')
    writeFile(root, 'bots/clean-bot/memory/MEMORY.md', 'TOP SECRET MEMORY CONTENT')
    writeFile(root, 'bots/clean-bot/sessions/s1.jsonl', '{"chat":"TOP SECRET SESSION"}')
    writeFile(root, 'bots/clean-bot/memory.db', 'SQLITE MEMORY')
    writeFile(root, 'sessions/legacy.jsonl', 'legacy transcript')
    writeFile(root, 'agent/credentials.enc', 'v1:server-secret')

    const st = stageOnce(root, { kind: 'bot', slug: 'clean-bot', generateReadme: false })
    const p = st.preview
    check('clean bot export passes scan', p.passed === true && p.blockedFindings.length === 0, p.blockedFindings)
    check('bot package contains ONLY bot.json (no memory/session/credentials)', p.files.length === 1 && p.files[0].path === 'bot.json', p.files.map((f) => f.path))
    const manifest = JSON.parse(readFileSync(join(st.stagingDir, 'bot.json'), 'utf-8'))
    check('bot.json version=1 and non-empty name', manifest.version === 1 && manifest.name === 'Clean Bot')
    check('bot soul is redacted with both secret families removed', typeof manifest.soul === 'string' && !manifest.soul.includes(botSecretOpenai) && !manifest.soul.includes(botSecretGithub) && /\[redacted\]/i.test(manifest.soul), manifest.soul)
    check('local file avatar is dropped', manifest.avatar === undefined, manifest.avatar)
    check('custom_* model provider is dropped', manifest.defaultModel === undefined, manifest.defaultModel)
    check('enabledSkills includes bot-skill', Array.isArray(manifest.enabledSkills) && manifest.enabledSkills.includes('bot-skill'), manifest.enabledSkills)
    check('enabledPlugins includes non-retired bot-plugin and excludes retired models', manifest.enabledPlugins.includes('bot-plugin') && !manifest.enabledPlugins.includes('models'), manifest.enabledPlugins)
    const rawBot = readFileSync(join(st.stagingDir, 'bot.json'), 'utf-8')
    check('bot package leaks no memory/session/credential content', !rawBot.includes('TOP SECRET') && !rawBot.includes('SQLITE') && !rawBot.includes('server-secret'))
    st.cleanup()

    const withReadme = stageOnce(root, { kind: 'bot', slug: 'clean-bot' })
    const paths = withReadme.preview.files.map((f) => f.path)
    check('bot README uses fatiao-bot topic and includes install guidance', paths.includes('README.md') && readFileSync(join(withReadme.stagingDir, 'README.md'), 'utf-8').includes('fatiao-bot'))
    withReadme.cleanup()
  }

  // ──────────────────────────────────────────────────────────────────────
  // 6. Candidates merged with published records
  // ──────────────────────────────────────────────────────────────────────
  {
    const root = makeRoot('candidates')
    makeSkill(root, 'listed-skill')
    makePlugin(root, 'listed-plugin')
    const record = {
      repo: 'octocat/fatiao-skill-listed-skill',
      url: 'https://github.com/octocat/fatiao-skill-listed-skill',
      commitSha: '1234567890abcdef1234567890abcdef12345678',
      publishedAt: '2026-01-01T00:00:00.000Z',
      topic: 'fatiao-skill',
    }
    writeMarketPublishedRecord(root, 'skill', 'listed-skill', record)
    const persisted = readMarketPublishedMap(root)
    check('published map persists keyed by kind:slug', persisted['skill:listed-skill']?.repo === record.repo)
    const skills = listPublishCandidates(root, 'skill')
    const skillCand = skills.find((c) => c.slug === 'listed-skill')
    check('skill candidate includes lastPublished', Boolean(skillCand) && skillCand.lastPublished?.repo === record.repo && skillCand.kind === 'skill')
    const plugins = listPublishCandidates(root, 'plugin')
    const pluginCand = plugins.find((c) => c.slug === 'listed-plugin')
    check('plugin candidate includes version/description', Boolean(pluginCand) && pluginCand.kind === 'plugin' && pluginCand.version === '1.0.0')
  }
} finally {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
}

console.log(`\nPASSED (${checks} assertions)`)
