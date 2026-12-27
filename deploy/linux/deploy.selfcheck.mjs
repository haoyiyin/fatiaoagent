#!/usr/bin/env node
// deploy/linux/deploy.selfcheck.mjs
//
// WHY THIS GATE EXISTS
// Lane W1-C ships the Linux WebUI deployment surface: a multi-arch Docker image,
// Docker Compose file, non-Docker installer, container entrypoint, operator docs,
// and CI workflow. A regression in any of these breaks one-command installs on
// linux/amd64 or linux/arm64, or silently removes the non-Docker fallback.
//
// run: node deploy/linux/deploy.selfcheck.mjs
// pure node (no Electron imports; uses bash/sh only for syntax + installer dry-runs)

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')

let assertions = 0
const failures = []
function check(condition, message) {
  assertions += 1
  if (!condition) failures.push(message)
}
function eq(actual, expected, message) {
  assertions += 1
  if (actual !== expected) {
    failures.push(`${message}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`)
  }
}
function read(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8')
}
function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    ...options
  })
}
function findBin(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return null
}

const scratch = mkdtempSync(join(tmpdir(), 'fatiao-deploy-selfcheck-'))
let tmpPaths = [scratch]
const spawnedPids = []

try {
  const bashBin = findBin('bash') || 'bash'
  const shBin = findBin('sh') || 'sh'
  const installScript = join(HERE, 'install.sh')
  const entrypointScript = join(HERE, 'entrypoint.sh')
  const shellQuote = (value) => {
    const quoted = run(bashBin, ['-c', 'printf "%q" "$1"', '_', value])
    if (quoted.status !== 0) throw new Error(`failed to shell-quote ${value}: ${quoted.stderr}`)
    return quoted.stdout
  }

  // -------------------------------------------------------------------------
  // 1. Shell syntax gates
  // -------------------------------------------------------------------------
  const bashSyntax = run(bashBin, ['-n', installScript])
  eq(bashSyntax.status, 0, `bash -n deploy/linux/install.sh failed: ${bashSyntax.stderr || bashSyntax.stdout}`)

  const shSyntax = run(shBin, ['-n', entrypointScript])
  eq(shSyntax.status, 0, `sh -n deploy/linux/entrypoint.sh failed: ${shSyntax.stderr || shSyntax.stdout}`)

  // -------------------------------------------------------------------------
  // 2. install.sh --help and dry-run plans (bash + native + auto fallback)
  // -------------------------------------------------------------------------
  const help = run(bashBin, [installScript, '--help'])
  eq(help.status, 0, `install.sh --help failed: ${help.stderr}`)
  for (const token of [
    '--mode',
    '--port',
    '--bind',
    '--dir',
    '--data-dir',
    '--token',
    '--source-dir',
    '--release-tag',
    '--no-start',
    '--dry-run',
    '--help',
    'docker',
    'native',
    'auto'
  ]) {
    check(help.stdout.includes(token), `install.sh --help must mention ${token}`)
  }

  const dockerTarget = join(scratch, 'docker-install')
  const dockerData = join(scratch, 'docker-data')
  const dockerDry = run(bashBin, [
    installScript,
    '--dry-run',
    '--mode',
    'docker',
    '--dir',
    dockerTarget,
    '--data-dir',
    dockerData,
    '--port',
    '18791',
    '--bind',
    '127.0.0.1'
  ])
  eq(dockerDry.status, 0, `docker dry-run failed: ${dockerDry.stderr}`)
  check(dockerDry.stdout.includes('mode: docker'), 'docker dry-run must report mode: docker')
  check(/arch: linux-(x64|arm64) \(/.test(dockerDry.stdout), 'docker dry-run must report detected Linux arch')
  check(dockerDry.stdout.includes(`install_dir: ${dockerTarget}`), 'docker dry-run must report install_dir')
  check(dockerDry.stdout.includes(`data_dir: ${dockerData}`), 'docker dry-run must report data_dir')
  check(dockerDry.stdout.includes('docker-compose.yml'), 'docker dry-run must mention docker-compose.yml')
  check(dockerDry.stdout.includes('api/health'), 'docker dry-run must mention healthcheck polling')
  check(dockerDry.stdout.includes('up -d'), 'docker dry-run must mention compose up -d')
  check(!existsSync(dockerTarget), 'docker --dry-run must not create install dir')
  check(!existsSync(dockerData), 'docker --dry-run must not create data dir')

  const nativeTarget = join(scratch, 'native-install')
  const nativeData = join(scratch, 'native-data')
  const nativeDry = run(bashBin, [
    installScript,
    '--dry-run',
    '--mode',
    'native',
    '--dir',
    nativeTarget,
    '--data-dir',
    nativeData,
    '--source-dir',
    ROOT
  ])
  eq(nativeDry.status, 0, `native dry-run failed: ${nativeDry.stderr}`)
  check(nativeDry.stdout.includes('mode: native'), 'native dry-run must report mode: native')
  check(/arch: linux-(x64|arm64) \(/.test(nativeDry.stdout), 'native dry-run must report detected Linux arch')
  check(nativeDry.stdout.includes(`install_dir: ${nativeTarget}`), 'native dry-run must report install_dir')
  check(nativeDry.stdout.includes(`data_dir: ${nativeData}`), 'native dry-run must report data_dir')
  check(nativeDry.stdout.includes('fatiao-agent-web'), 'native dry-run must mention launcher CLI')
  check(nativeDry.stdout.includes('webui.log'), 'native dry-run must mention rotating log path')
  check(nativeDry.stdout.includes('systemd'), 'native dry-run must mention systemd fallback plan')
  check(nativeDry.stdout.includes('source-dir'), 'native dry-run with --source-dir must mention local source')
  check(!existsSync(nativeTarget), 'native --dry-run must not create install dir')
  check(!existsSync(nativeData), 'native --dry-run must not create data dir')

  // Auto mode with a PATH that hides docker must fall back to native.
  const fakeBin = join(scratch, 'nodocker-bin')
  const mkdirVia = run(bashBin, ['-c', `mkdir -p "${fakeBin}"`])
  eq(mkdirVia.status, 0, 'failed to create fake PATH directory')
  for (const cmd of ['id', 'uname']) {
    const src = findBin(cmd)
    check(Boolean(src), `required test command not found: ${cmd}`)
    if (src) symlinkSync(src, join(fakeBin, cmd))
  }
  const autoDry = run(
    bashBin,
    [
      installScript,
      '--dry-run',
      '--mode',
      'auto',
      '--dir',
      join(scratch, 'auto-install'),
      '--data-dir',
      join(scratch, 'auto-data')
    ],
    { env: { ...process.env, PATH: fakeBin } }
  )
  eq(autoDry.status, 0, `auto dry-run with docker hidden failed: ${autoDry.stderr}`)
  check(autoDry.stdout.includes('requested_mode: auto'), 'auto dry-run must report requested_mode: auto')
  check(
    /^\[dry-run\] mode: native$/m.test(autoDry.stdout),
    'auto dry-run with docker hidden must fall back to native mode'
  )
  check(!/^\[dry-run\] mode: docker$/m.test(autoDry.stdout), 'auto dry-run must not select docker when docker is hidden')
  check(!existsSync(join(scratch, 'auto-install')), 'auto --dry-run must not create install dir')

  // Release URL resolution: `latest` uses GitHub's /releases/latest/download alias,
  // explicit tags use /releases/download/<tag>, and script executes safely over stdin.
  const latestDry = run(bashBin, [installScript, '--dry-run', '--mode', 'native', '--release-tag', 'latest'])
  eq(latestDry.status, 0, `native dry-run with --release-tag latest failed: ${latestDry.stderr}`)
  check(
    latestDry.stdout.includes('https://github.com/haoyiyin/fatiaoagent/releases/latest/download/fatiao-agent-linux-'),
    'latest dry-run must print the /releases/latest/download/ tarball URL'
  )
  check(
    !latestDry.stdout.includes('/releases/download/latest/'),
    'latest dry-run must not print /releases/download/latest/'
  )
  const explicitDry = run(bashBin, [installScript, '--dry-run', '--mode', 'native', '--release-tag', 'v1.2.3'])
  eq(explicitDry.status, 0, `native dry-run with explicit tag failed: ${explicitDry.stderr}`)
  check(
    explicitDry.stdout.includes('https://github.com/haoyiyin/fatiaoagent/releases/download/v1.2.3/fatiao-agent-linux-'),
    'explicit tag dry-run must print the /releases/download/v1.2.3/ tarball URL'
  )
  const pipedDry = run(bashBin, ['-s', '--', '--dry-run', '--mode', 'auto'], {
    input: read('deploy/linux/install.sh')
  })
  eq(pipedDry.status, 0, `piped install.sh dry-run failed: ${pipedDry.stderr}`)
  check(pipedDry.stdout.includes('Fatiao Agent Linux WebUI installer'), 'piped install.sh must print the dry-run plan')

  // -------------------------------------------------------------------------
  // 3. entrypoint.sh contract
  // -------------------------------------------------------------------------
  const entrypoint = read('deploy/linux/entrypoint.sh')
  check(entrypoint.startsWith('#!/usr/bin/env sh'), 'entrypoint.sh must use POSIX sh shebang')
  check(entrypoint.includes('set -eu'), 'entrypoint.sh must use set -eu')
  check(entrypoint.includes('FATIAO_DATA_ROOT'), 'entrypoint.sh must ensure FATIAO_DATA_ROOT exists')
  check(entrypoint.includes('exec node /app/apps/desktop/out/web/server.cjs'), 'entrypoint.sh must exec the WebUI server')
  check(!/\bnode\s+[^&\n]*&/.test(entrypoint), 'entrypoint.sh must not background Node')

  // -------------------------------------------------------------------------
  // 4. Dockerfile contract (multi-stage, multi-arch runtime, healthcheck)
  // -------------------------------------------------------------------------
  const dockerfile = read('deploy/linux/Dockerfile')
  check(/FROM\s+node:24-bookworm-slim\s+AS\s+builder/i.test(dockerfile), 'Dockerfile must define builder stage on node:24-bookworm-slim')
  check(/FROM\s+node:24-bookworm-slim\s+AS\s+runtime/i.test(dockerfile), 'Dockerfile must define runtime stage on node:24-bookworm-slim')
  check(/ARG\s+TARGETARCH/.test(dockerfile), 'Dockerfile builder must declare ARG TARGETARCH')
  check(dockerfile.includes('pnpm install --frozen-lockfile'), 'Dockerfile must install deps with frozen lockfile')
  check(dockerfile.includes('build:web-server'), 'Dockerfile must build out/web/server.cjs via build:web-server')
  check(dockerfile.includes('stage-office-engine.mjs --platform linux-x64'), 'Dockerfile must stage Linux office wasm engine')
  check(dockerfile.includes('pnpm prune --prod'), 'Dockerfile must prune dev-only dependencies')
  const stages = dockerfile.split(/^FROM\s+/m)
  const builderStage = stages.find((stage) => /AS\s+builder\b/i.test(stage.split('\n')[0])) || ''
  const runtimeStage = stages.find((stage) => /AS\s+runtime\b/i.test(stage.split('\n')[0])) || ''
  check(builderStage.includes('build-essential'), 'Dockerfile builder stage must install build-essential for node-gyp native rebuilds')
  check(!runtimeStage.includes('build-essential'), 'Dockerfile runtime stage must not install build-essential')
  check(dockerfile.includes('chromium'), 'Dockerfile runtime must install chromium')
  check(dockerfile.includes('fonts-noto-cjk'), 'Dockerfile runtime must install fonts-noto-cjk')
  check(dockerfile.includes('fonts-liberation'), 'Dockerfile runtime must install fonts-liberation')
  check(dockerfile.includes('tini'), 'Dockerfile runtime must install/use tini')
  check(/HEALTHCHECK\b/.test(dockerfile), 'Dockerfile must declare HEALTHCHECK')
  check(dockerfile.includes('/api/health'), 'Dockerfile healthcheck must hit /api/health')
  check(/^USER\s+fatiao\s*$/m.test(dockerfile), 'Dockerfile must run as non-root USER fatiao')
  check(!/^USER\s+root\s*$/m.test(dockerfile), 'Dockerfile must not switch back to USER root')
  check(dockerfile.includes('10001'), 'Dockerfile must create fatiao uid/gid 10001')
  check(dockerfile.includes('FATIAO_CHROMIUM_IDLE_MS'), 'Dockerfile must set FATIAO_CHROMIUM_IDLE_MS')
  check(dockerfile.includes('FATIAO_WEB_PACKAGED=1'), 'Dockerfile must set FATIAO_WEB_PACKAGED=1')
  check(dockerfile.includes('VOLUME ["/data"]'), 'Dockerfile must declare /data volume')
  check(dockerfile.includes('EXPOSE 18790'), 'Dockerfile must expose port 18790')
  check(
    dockerfile.includes('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/fatiao-entrypoint.sh"]'),
    'Dockerfile entrypoint must run tini + fatiao-entrypoint.sh'
  )
  check(dockerfile.includes('out/main/agentWorker.js'), 'Dockerfile must copy out/main/agentWorker.js')
  check(dockerfile.includes('out/main/modelRuntime.mjs'), 'Dockerfile must copy out/main/modelRuntime.mjs')
  check(dockerfile.includes('out/renderer'), 'Dockerfile must copy out/renderer')
  check(dockerfile.includes('apps/desktop/resources'), 'Dockerfile must copy resources')
  check(dockerfile.includes('org.opencontainers.image.source'), 'Dockerfile must declare OCI source label')
  check(dockerfile.includes('org.opencontainers.image.licenses'), 'Dockerfile must declare OCI license label')
  check(dockerfile.includes('max-old-space-size=4096'), 'Dockerfile build must raise Node heap to 4096 MB for QEMU/arm64 builds')

  // -------------------------------------------------------------------------
  // 5. docker-compose.yml contract
  // -------------------------------------------------------------------------
  const compose = read('deploy/linux/docker-compose.yml')
  check(/^services:\s*$/m.test(compose), 'docker-compose.yml must define services')
  check(!/^version:\s*/m.test(compose), 'docker-compose.yml must not use deprecated version key')
  check(compose.includes('fatiao-agent:'), 'docker-compose.yml must define fatiao-agent service')
  check(compose.includes('init: true'), 'docker-compose.yml must set init: true')
  check(compose.includes('shm_size:'), 'docker-compose.yml must set shm_size for Chromium')
  check(compose.includes('healthcheck:'), 'docker-compose.yml must define healthcheck')
  check(compose.includes('fatiao-data:/data'), 'docker-compose.yml must mount fatiao-data:/data')
  check(/^volumes:\s*$/m.test(compose) && /^\s+fatiao-data:\s*$/m.test(compose), 'docker-compose.yml must declare fatiao-data volume')
  check(compose.includes('FATIAO_WEB_PORT'), 'docker-compose.yml must reference FATIAO_WEB_PORT')
  check(compose.includes('FATIAO_CHROMIUM_IDLE_MS'), 'docker-compose.yml must reference FATIAO_CHROMIUM_IDLE_MS')
  check(compose.includes('FATIAO_WEB_TOKEN'), 'docker-compose.yml must pass FATIAO_WEB_TOKEN')
  check(compose.includes('/api/health'), 'docker-compose.yml healthcheck must hit /api/health')
  check(compose.includes('ghcr.io/haoyiyin/fatiaoagent-linux'), 'docker-compose.yml must reference published GHCR image')
  check(compose.includes('dockerfile: deploy/linux/Dockerfile'), 'docker-compose.yml must reference deploy/linux/Dockerfile')

  // -------------------------------------------------------------------------
  // 6. CI workflow contract (tests + both arches for tarballs and Docker)
  // -------------------------------------------------------------------------
  const workflow = read('.github/workflows/linux-webui.yml')
  check(workflow.includes('workflow_dispatch:'), 'workflow must support workflow_dispatch')
  check(workflow.includes("tags:") && workflow.includes("'v*'"), 'workflow must trigger on v* tags')
  check(workflow.includes('pull_request:'), 'workflow must trigger on pull_request')
  for (const p of [
    'apps/desktop/src/main/web/**',
    'apps/desktop/src/renderer/src/web/**',
    'deploy/linux/**',
    '.github/workflows/linux-webui.yml'
  ]) {
    check(workflow.includes(p), `workflow pull_request paths must include ${p}`)
  }
  check(workflow.includes('test-webui:'), 'workflow must define test-webui job')
  check(workflow.includes('build-tarballs:'), 'workflow must define build-tarballs job')
  check(workflow.includes('build-docker:'), 'workflow must define build-docker job')
  check(workflow.includes('pnpm typecheck:desktop'), 'workflow test job must run typecheck:desktop')
  check(workflow.includes('build:web-server'), 'workflow must build WebUI server')
  check(workflow.includes('apps/desktop/src/main/web/*.selfcheck.mjs'), 'workflow must run main/web selfchecks')
  check(workflow.includes('apps/desktop/src/renderer/src/web/*.selfcheck.mjs'), 'workflow must run renderer web selfchecks')
  check(workflow.includes('deploy/linux/deploy.selfcheck.mjs'), 'workflow must run deploy.selfcheck.mjs')
  check(
    workflow.includes('node --import tsx "$f"'),
    'workflow must run TS-backed web selfchecks with node --import tsx'
  )
  check(workflow.includes('arch: x64') && workflow.includes('arch: arm64'), 'workflow tarball matrix must cover x64 and arm64')
  check(workflow.includes('platform: linux-x64') && workflow.includes('platform: linux-arm64'), 'workflow tarball matrix must cover linux-x64 and linux-arm64')
  check(workflow.includes('ubuntu-24.04-arm'), 'workflow must include arm64 runner')
  check(workflow.includes('fatiao-agent-linux-'), 'workflow must build fatiao-agent-linux-* tarball names')
  check(workflow.includes('SHA256SUMS'), 'workflow tarball job must generate SHA256SUMS')
  check(workflow.includes('actions/upload-artifact@v4'), 'workflow must upload tarball artifacts')
  check(!workflow.includes('docker/setup-qemu-action@v3'), 'workflow docker job must not use QEMU emulation')
  check(workflow.includes('platform: linux/amd64'), 'workflow docker matrix must include linux/amd64')
  check(workflow.includes('platform: linux/arm64'), 'workflow docker matrix must include linux/arm64')
  check(workflow.includes('runner: ubuntu-latest'), 'workflow docker amd64 must run on ubuntu-latest')
  check(workflow.includes('runner: ubuntu-24.04-arm'), 'workflow docker arm64 must run natively on ubuntu-24.04-arm')
  check(workflow.includes('docker/setup-buildx-action@v3'), 'workflow docker job must set up Buildx')
  check(workflow.includes('fatiao-agent-linux:ci-'), 'workflow docker job must load native image for smoke test')
  check(workflow.includes('/api/health'), 'workflow docker smoke test must check /api/health')
  check(workflow.includes('/usr/bin/chromium --version'), 'workflow docker smoke test must check chromium')
  check(workflow.includes('merge-docker-manifest:'), 'workflow must define merge-docker-manifest job')
  check(workflow.includes('docker buildx imagetools create'), 'manifest job must create multi-arch manifest via imagetools')
  check(workflow.includes('fatiaoagent-linux'), 'workflow must tag GHCR fatiaoagent-linux image')
  check(workflow.includes('publish-tarballs:'), 'workflow must define publish-tarballs job')
  check(workflow.includes('SHA256SUMS-linux.txt'), 'publish-tarballs must publish SHA256SUMS-linux.txt')
  check(workflow.includes('gh release upload'), 'publish-tarballs must upload via gh release upload')
  check(workflow.includes('fatiao-agent-linux-*.tar.gz'), 'publish-tarballs must collect fatiao-agent-linux-*.tar.gz')
  check(workflow.includes('needs: test-webui'), 'docker job must depend on test-webui')
  check(workflow.includes('deploy/linux/Dockerfile'), 'workflow docker job must use deploy/linux/Dockerfile')

  // Checksum candidate order in install.sh
  const installText = read('deploy/linux/install.sh')
  const candidateLoop = installText.match(/for candidate in (SHA256SUMS[^;]+); do/)
  check(Boolean(candidateLoop), 'install.sh must iterate checksum candidates')
  if (candidateLoop) {
    eq(candidateLoop[1].trim(), 'SHA256SUMS-linux.txt SHA256SUMS SHA256SUMS.txt', 'install.sh must try checksum candidates in order')
  }

  // Native --source-dir build must not download Electron and must stage the
  // arch-independent Linux office wasm engine before linking the runtime.
  check(
    installText.includes('export ELECTRON_SKIP_BINARY_DOWNLOAD=1'),
    'install.sh --source-dir build must export ELECTRON_SKIP_BINARY_DOWNLOAD=1'
  )
  check(
    /export NODE_OPTIONS=.*max-old-space-size=4096/.test(installText),
    'install.sh --source-dir build must set NODE_OPTIONS with a 4096 MB heap'
  )
  check(
    installText.includes('stage-office-engine.mjs --platform linux-x64'),
    'install.sh --source-dir must stage the Linux office wasm engine'
  )
  check(
    installText.includes('apps/desktop/resources/office/linux-x64/receipt.json'),
    'install.sh must stage office engine when linux-x64 receipt.json is missing'
  )
  check(
    installText.includes('echo "  Bind:  ${BIND}:${PORT} (put an HTTPS reverse proxy in front for remote access)"'),
    'install.sh access summary must warn about HTTPS reverse proxy for wildcard binds'
  )

  // Docker CI must exercise the shipped multi-arch docker-compose deployment on
  // both amd64 and arm64 before publishing, including auth-gated RPC + office.
  check(
    workflow.includes('docker compose -f deploy/linux/docker-compose.yml'),
    'workflow must run the real deploy/linux/docker-compose.yml deployment'
  )
  check(
    workflow.includes('up -d --no-build'),
    'workflow compose smoke test must start the loaded CI image with --no-build'
  )
  check(workflow.includes('/api/auth/login'), 'workflow compose smoke test must verify /api/auth/login')
  check(workflow.includes('fatiao_session='), 'workflow compose smoke test must verify the session cookie')
  check(workflow.includes('/api/rpc'), 'workflow compose smoke test must verify /api/rpc')
  check(workflow.includes('channels:catalog'), 'workflow compose smoke test must verify channels:catalog')
  check(workflow.includes('skills:list'), 'workflow compose smoke test must verify skills:list')
  check(workflow.includes('receipt.json'), 'workflow compose smoke test must verify the staged Linux office receipt')
  check(workflow.includes('steamclient.so'), 'workflow compose smoke test must reject steamclient.so dlopen noise')
  check(
    workflow.includes('"${compose[@]}" exec -T -e HEALTH_JSON="$health" fatiao-agent node -e') &&
      workflow.includes('"${compose[@]}" exec -T -e CHANNELS_JSON="$channels_json" -e SKILLS_JSON="$skills_json" fatiao-agent node -e') &&
      !workflow.includes('HEALTH_JSON="$health" node -e'),
    'workflow compose smoke test must run exec -T ... fatiao-agent node -e, not bare host node -e'
  )
  check(
    !workflow.includes("if: steps.publish.outputs.push != 'true'"),
    'workflow load build + compose smoke test must run unconditionally before publish'
  )

  // -------------------------------------------------------------------------
  // 7. README bilingual + operator coverage
  // -------------------------------------------------------------------------
  const readme = read('deploy/linux/README.md')
  check(/[\u4e00-\u9fff]/.test(readme), 'README must include Chinese operator copy')
  check(/Deployment|install|proxy/i.test(readme), 'README must include English operator copy')
  check(readme.includes('Fatiao Agent'), 'README must use the Fatiao Agent product name')
  check(!readme.includes('Fatiao Desktop'), 'README must not call the product Fatiao Desktop')
  for (const topic of [
    'docker compose',
    'linux/amd64',
    'linux/arm64',
    'install.sh',
    '--mode native',
    'systemd',
    'proot',
    'Nginx',
    'Caddy',
    'HTTPS',
    'FATIAO_DATA_ROOT',
    'FATIAO_WEB_TOKEN',
    'FATIAO_MASTER_KEY',
    'FATIAO_CHROMIUM_IDLE_MS',
    '/api/health'
  ]) {
    check(readme.toLowerCase().includes(topic.toLowerCase()), `README must document ${topic}`)
  }
  check(!readme.includes('v3.6.6'), 'deploy README must not hardcode a release tag')

  // -------------------------------------------------------------------------
  // 8. Root READMEs: one-command installer, Linux WebUI docs, channel badge
  // -------------------------------------------------------------------------
  const installSnippet = 'curl -fsSL https://raw.githubusercontent.com/haoyiyin/fatiaoagent/main/deploy/linux/install.sh | bash'
  for (const rel of ['README.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md', 'deploy/linux/README.md']) {
    const text = read(rel)
    check(text.includes(installSnippet), `${rel} must include the one-command install snippet`)
  }
  for (const rel of ['README.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md']) {
    const text = read(rel)
    check(text.includes('deploy/linux/README.md'), `${rel} must link to deploy/linux/README.md`)
    check(text.includes('platform-Windows%20%7C%20macOS%20%7C%20Linux%20WebUI-lightgrey'), `${rel} must show the Linux WebUI platform badge`)
    check(text.includes('| **Linux WebUI'), `${rel} must include a Linux WebUI download table row`)
    const checksumRowCount = text.split('`SHA256SUMS.txt`').length - 1
    check(checksumRowCount === 1, `${rel} must contain exactly one SHA256SUMS.txt Checksums row (found ${checksumRowCount})`)
  }

  // -------------------------------------------------------------------------
  // 9. Installer address formatting, token redaction, status, and --no-start
  // -------------------------------------------------------------------------
  const secretToken = 'super-secret-token-227'
  const addressCases = [
    { bind: '127.0.0.1', urlHost: '127.0.0.1', publishHost: '127.0.0.1' },
    { bind: '0.0.0.0', urlHost: '127.0.0.1', publishHost: '0.0.0.0' },
    { bind: '::1', urlHost: '[::1]', publishHost: '[::1]' },
    { bind: '[::1]', urlHost: '[::1]', publishHost: '[::1]' },
    { bind: '::', urlHost: '[::1]', publishHost: '[::]' },
    { bind: '2001:db8::5', urlHost: '[2001:db8::5]', publishHost: '[2001:db8::5]' }
  ]
  for (const { bind, urlHost, publishHost } of addressCases) {
    const port = '19327'
    const slug = bind.replace(/[^a-z0-9]/gi, '_')
    const dry = run(bashBin, [
      installScript,
      '--dry-run',
      '--mode',
      'docker',
      '--bind',
      bind,
      '--port',
      port,
      '--token',
      secretToken,
      '--dir',
      join(scratch, `addr-${slug}`),
      '--data-dir',
      join(scratch, `addr-data-${slug}`)
    ])
    eq(dry.status, 0, `docker dry-run for --bind ${bind} failed: ${dry.stderr}`)
    check(
      dry.stdout.includes(`http://${urlHost}:${port}/api/health`),
      `--bind ${bind} dry-run must use bracketed/formatted health URL`
    )
    check(
      !dry.stdout.includes(`http://::1:${port}`),
      `--bind ${bind} dry-run must not emit unbracketed IPv6 URLs`
    )
    check(
      dry.stdout.includes(`publish: ${publishHost}:${port}:18790`),
      `--bind ${bind} dry-run must report bracketed Docker publish mapping`
    )
    check(dry.stdout.includes("--noproxy '*'"), `--bind ${bind} dry-run probe must use curl --noproxy`)
    check(!dry.stdout.includes(secretToken), `--bind ${bind} dry-run must not echo a provided token`)
  }

  const nativeIpv6Dry = run(bashBin, [
    installScript,
    '--dry-run',
    '--mode',
    'native',
    '--bind',
    '::1',
    '--port',
    '19328',
    '--token',
    secretToken,
    '--source-dir',
    ROOT
  ])
  eq(nativeIpv6Dry.status, 0, `native IPv6 dry-run failed: ${nativeIpv6Dry.stderr}`)
  check(
    nativeIpv6Dry.stdout.includes('http://[::1]:19328/api/health'),
    'native IPv6 dry-run must use bracketed loopback health URL'
  )
  check(!nativeIpv6Dry.stdout.includes(secretToken), 'native dry-run must not echo a provided token')

  // Fake command directory for native installs: keeps all writes in scratch and
  // guarantees no real systemctl/docker daemon can be touched.
  const makeFakeBin = (name, opts = {}) => {
    const dir = join(scratch, name)
    mkdirSync(dir, { recursive: true })
    for (const cmd of [
      'uname',
      'rm',
      'ln',
      'mkdir',
      'chmod',
      'cat',
      'pwd',
      'sleep',
      'dirname',
      'nohup',
      'tail',
      'wc',
      'mv',
      'openssl',
      'od',
      'tr'
    ]) {
      const src = findBin(cmd)
      if (src) symlinkSync(src, join(dir, cmd))
    }
    symlinkSync(bashBin, join(dir, 'bash'))
    if (opts.uid !== undefined) {
      writeFileSync(join(dir, 'id'), `#!${shBin}\nprintf '%s\\n' ${opts.uid}\n`)
      chmodSync(join(dir, 'id'), 0o755)
    } else {
      const idSrc = findBin('id')
      if (idSrc) symlinkSync(idSrc, join(dir, 'id'))
    }
    writeFileSync(
      join(dir, 'node'),
      `#!${shBin}\nif [ "\${1:-}" = "-v" ]; then echo v24.22.3; exit 0; fi\nexec sleep 30\n`
    )
    chmodSync(join(dir, 'node'), 0o755)
    writeFileSync(join(dir, 'chromium'), `#!${shBin}\nexit 0\n`)
    chmodSync(join(dir, 'chromium'), 0o755)
    if (opts.systemctlLog) {
      writeFileSync(
        join(dir, 'systemctl'),
        `#!${shBin}\necho "$*" >> "${opts.systemctlLog}"\nexit 0\n`
      )
      chmodSync(join(dir, 'systemctl'), 0o755)
    }
    return dir
  }

  const fakeNativeEnv = (overrides) => {
    const env = { ...process.env, ...overrides }
    delete env.FATIAO_CHROMIUM_PATH
    return env
  }

  const fakeSource = join(scratch, 'fake-source')
  mkdirSync(join(fakeSource, 'apps/desktop/out/web'), { recursive: true })
  writeFileSync(join(fakeSource, 'apps/desktop/out/web/server.cjs'), '// fixture\n')
  mkdirSync(join(fakeSource, 'apps/desktop/resources/office/linux-x64'), { recursive: true })
  writeFileSync(join(fakeSource, 'apps/desktop/resources/office/linux-x64/receipt.json'), '{}\n')

  // Docker --no-start: writes temp config only, never starts compose, never claims ready.
  const dockerGuardDir = join(scratch, 'docker-guard-bin')
  mkdirSync(dockerGuardDir, { recursive: true })
  const dockerLog = join(scratch, 'docker-calls.log')
  const fakeDocker = join(dockerGuardDir, 'docker')
  writeFileSync(
    fakeDocker,
    `#!${shBin}\necho "$*" >> "${dockerLog}"\nif [ "$1" = "compose" ] && [ "$2" = "version" ]; then exit 0; fi\nexit 99\n`
  )
  chmodSync(fakeDocker, 0o755)
  const dockerNoStartDir = join(scratch, 'docker-nostart')
  const dockerNoStartData = join(scratch, 'docker-nostart-data')
  const dockerNoStart = run(
    bashBin,
    [
      installScript,
      '--mode',
      'docker',
      '--no-start',
      '--bind',
      '::1',
      '--port',
      '19329',
      '--dir',
      dockerNoStartDir,
      '--data-dir',
      dockerNoStartData
    ],
    {
      env: {
        ...process.env,
        PATH: `${dockerGuardDir}:${process.env.PATH || '/usr/bin:/bin'}`
      }
    }
  )
  eq(dockerNoStart.status, 0, `docker --no-start failed: ${dockerNoStart.stderr}`)
  check(
    dockerNoStart.stdout.includes('Fatiao Agent is configured but not started.'),
    'docker --no-start must say configured (not ready)'
  )
  check(
    !/Fatiao Agent is ready\./.test(dockerNoStart.stdout),
    'docker --no-start must not claim the service is ready'
  )
  check(
    dockerNoStart.stdout.includes(`Start manually with: (cd ${dockerNoStartDir} && docker compose -f docker-compose.yml up -d)`),
    'docker --no-start must print the compose start command'
  )
  const dockerEnv = readFileSync(join(dockerNoStartDir, '.env'), 'utf8')
  const dockerToken = dockerEnv.match(/^FATIAO_WEB_TOKEN=(.+)$/m)?.[1] || ''
  check(/^[0-9a-f]{32}$/.test(dockerToken), 'docker --no-start must persist a generated 32-char hex token')
  check(
    dockerNoStart.stdout.includes(`Token: ${dockerToken}`),
    'docker --no-start must keep the generated token available in output'
  )
  check(dockerEnv.includes('FATIAO_WEB_BIND=[::1]'), 'docker .env must bracket an IPv6 bind')
  check(dockerEnv.includes('FATIAO_WEB_PORT=19329'), 'docker .env must persist the selected port')
  const dockerCompose = readFileSync(join(dockerNoStartDir, 'docker-compose.yml'), 'utf8')
  check(
    dockerCompose.includes('${FATIAO_WEB_BIND:-127.0.0.1}:${FATIAO_WEB_PORT:-18790}:18790'),
    'generated compose ports must retain literal safe defaults when .env is absent'
  )
  check(
    !dockerCompose.includes('[::1]') && !dockerCompose.includes('19329'),
    'generated compose YAML must not inject the selected bind or port defaults'
  )
  check(dockerCompose.includes("--noproxy '*'"), 'generated compose healthcheck must use curl --noproxy')
  const dockerCalls = existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8') : ''
  check(
    !/\b(up|pull|run|start)\b/.test(dockerCalls),
    `docker --no-start must not invoke compose up/pull/run (calls: ${JSON.stringify(dockerCalls)})`
  )

  // Native --no-start without systemd: background launcher command, configured (not ready).
  const nativeBgBin = makeFakeBin('native-bg-bin')
  const nativeBgHome = join(scratch, 'native-bg-home')
  mkdirSync(nativeBgHome, { recursive: true })
  const nativeBgDir = join(scratch, 'native-bg-install')
  const nativeBgData = join(scratch, 'native-bg-data')
  const nativeBg = run(
    bashBin,
    [
      installScript,
      '--mode',
      'native',
      '--no-start',
      '--source-dir',
      fakeSource,
      '--dir',
      nativeBgDir,
      '--data-dir',
      nativeBgData,
      '--bind',
      '::1',
      '--port',
      '19330'
    ],
    {
      env: fakeNativeEnv({
        PATH: nativeBgBin,
        HOME: nativeBgHome,
        XDG_CONFIG_HOME: join(nativeBgHome, '.config')
      })
    }
  )
  eq(nativeBg.status, 0, `native background --no-start failed: ${nativeBg.stderr}`)
  check(
    nativeBg.stdout.includes('Fatiao Agent is configured but not started.'),
    'native --no-start must say configured (not ready)'
  )
  check(
    !/Fatiao Agent is ready\./.test(nativeBg.stdout),
    'native --no-start must not claim the service is ready'
  )
  check(
    nativeBg.stdout.includes(`Start manually with: ${nativeBgDir}/bin/fatiao-agent-web start`),
    'native --no-start without systemd must print the launcher start command'
  )
  check(
    nativeBg.stdout.includes('http://[::1]:19330/'),
    'native --no-start access summary must use the bracketed IPv6 URL'
  )
  const nativeEnv = readFileSync(join(nativeBgDir, 'env'), 'utf8')
  const nativeToken = nativeEnv.match(/FATIAO_WEB_TOKEN='([^']+)'/)?.[1] || ''
  check(/^[0-9a-f]{32}$/.test(nativeToken), 'native --no-start must persist a generated 32-char hex token')
  check(
    nativeBg.stdout.includes(`Token: ${nativeToken}`),
    'native --no-start must keep the generated token available in output'
  )
  check(nativeEnv.includes("FATIAO_WEB_HOST='::1'"), 'native env must persist the IPv6 bind host')
  check(
    !existsSync(join(nativeBgDir, 'run/fatiao-agent-web.pid')),
    'native --no-start must not start a background process'
  )

  // Native --no-start with bracketed IPv6: BIND is normalized once before it is
  // persisted as FATIAO_WEB_HOST (Node cannot listen on a bracketed host).
  const nativeBracketBin = makeFakeBin('native-bracket-bin')
  const nativeBracketHome = join(scratch, 'native-bracket-home')
  mkdirSync(nativeBracketHome, { recursive: true })
  const nativeBracketDir = join(scratch, 'native-bracket-install')
  const nativeBracketData = join(scratch, 'native-bracket-data')
  const nativeBracket = run(
    bashBin,
    [
      installScript,
      '--mode',
      'native',
      '--no-start',
      '--source-dir',
      fakeSource,
      '--dir',
      nativeBracketDir,
      '--data-dir',
      nativeBracketData,
      '--bind',
      '[::1]',
      '--port',
      '19334'
    ],
    {
      env: fakeNativeEnv({
        PATH: nativeBracketBin,
        HOME: nativeBracketHome,
        XDG_CONFIG_HOME: join(nativeBracketHome, '.config')
      })
    }
  )
  eq(nativeBracket.status, 0, `native bracketed IPv6 --no-start failed: ${nativeBracket.stderr}`)
  check(
    nativeBracket.stdout.includes('http://[::1]:19334/'),
    'native --bind [::1] access summary must keep the bracketed IPv6 URL'
  )
  const nativeBracketEnv = readFileSync(join(nativeBracketDir, 'env'), 'utf8')
  check(
    nativeBracketEnv.includes("FATIAO_WEB_HOST='::1'"),
    'native --bind [::1] must persist the unbracketed IPv6 host for Node'
  )
  check(
    !nativeBracketEnv.includes("FATIAO_WEB_HOST='[::1]'"),
    'native env must not persist a bracketed FATIAO_WEB_HOST'
  )
  check(
    !existsSync(join(nativeBracketDir, 'run/fatiao-agent-web.pid')),
    'native bracketed IPv6 --no-start must not start a background process'
  )

  for (const emptyBind of ['', '[]']) {
    const emptyBindDry = run(bashBin, [
      installScript,
      '--dry-run',
      '--mode',
      'native',
      '--bind',
      emptyBind,
      '--dir',
      join(scratch, 'empty-bind-install')
    ])
    check(emptyBindDry.status !== 0, `--bind ${JSON.stringify(emptyBind)} must be rejected`)
    check(
      `${emptyBindDry.stderr}${emptyBindDry.stdout}`.includes('--bind must not be empty'),
      `--bind ${JSON.stringify(emptyBind)} must report an empty bind`
    )
  }

  // Native --no-start with a space in the install path: the non-systemd
  // launcher command must be shell-quoted with printf %q.
  const nativeSpaceBin = makeFakeBin('native-space-bin')
  const nativeSpaceHome = join(scratch, 'native-space-home')
  mkdirSync(nativeSpaceHome, { recursive: true })
  const nativeSpaceDir = join(scratch, 'native space install')
  const nativeSpaceData = join(scratch, 'native space data')
  const nativeSpace = run(
    bashBin,
    [
      installScript,
      '--mode',
      'native',
      '--no-start',
      '--source-dir',
      fakeSource,
      '--dir',
      nativeSpaceDir,
      '--data-dir',
      nativeSpaceData,
      '--bind',
      '[::1]',
      '--port',
      '19336'
    ],
    {
      env: fakeNativeEnv({
        PATH: nativeSpaceBin,
        HOME: nativeSpaceHome,
        XDG_CONFIG_HOME: join(nativeSpaceHome, '.config')
      })
    }
  )
  eq(nativeSpace.status, 0, `native space-path --no-start failed: ${nativeSpace.stderr}`)
  const nativeSpaceLauncher = join(nativeSpaceDir, 'bin/fatiao-agent-web')
  check(
    nativeSpace.stdout.includes(`Start manually with: ${shellQuote(nativeSpaceLauncher)} start`),
    'native --no-start launcher command must be shell-quoted for paths with spaces'
  )
  check(
    !nativeSpace.stdout.includes(`Start manually with: ${nativeSpaceLauncher} start`),
    'native --no-start must not print an unquoted launcher path with spaces'
  )
  const nativeSpaceStartLine = nativeSpace.stdout
    .split('\n')
    .find((line) => line.startsWith('Start manually with: '))
  if (nativeSpaceStartLine) {
    const nativeSpaceSyntax = run(bashBin, [
      '-n',
      '-c',
      nativeSpaceStartLine.slice('Start manually with: '.length)
    ])
    eq(nativeSpaceSyntax.status, 0, 'native --no-start launcher command must be shell-parseable')
  }

  // Docker --no-start with spaces in the install path: printed cd commands
  // must be shell-quoted with printf %q.
  const dockerSpaceDir = join(scratch, 'docker nostart space')
  const dockerSpaceData = join(scratch, 'docker nostart space data')
  const dockerSpace = run(
    bashBin,
    [
      installScript,
      '--mode',
      'docker',
      '--no-start',
      '--bind',
      '[::1]',
      '--port',
      '19335',
      '--dir',
      dockerSpaceDir,
      '--data-dir',
      dockerSpaceData
    ],
    {
      env: {
        ...process.env,
        PATH: `${dockerGuardDir}:${process.env.PATH || '/usr/bin:/bin'}`
      }
    }
  )
  eq(dockerSpace.status, 0, `docker space-path --no-start failed: ${dockerSpace.stderr}`)
  const quotedDockerSpaceDir = shellQuote(dockerSpaceDir)
  check(
    dockerSpace.stdout.includes(`Start manually with: (cd ${quotedDockerSpaceDir} && docker compose -f docker-compose.yml up -d)`),
    'docker --no-start must shell-quote cd paths with spaces'
  )
  check(
    dockerSpace.stdout.includes(`Logs:  (cd ${quotedDockerSpaceDir} && docker compose -f docker-compose.yml logs -f)`),
    'docker access summary must shell-quote cd paths with spaces'
  )
  check(
    !dockerSpace.stdout.includes(`(cd ${dockerSpaceDir} &&`),
    'docker --no-start must not print an unquoted cd path with spaces'
  )
  const dockerSpaceEnv = readFileSync(join(dockerSpaceDir, '.env'), 'utf8')
  check(dockerSpaceEnv.includes('FATIAO_WEB_BIND=[::1]'), 'docker .env must bracket IPv6 for space paths')
  const dockerSpaceCompose = readFileSync(join(dockerSpaceDir, 'docker-compose.yml'), 'utf8')
  check(
    dockerSpaceCompose.includes('${FATIAO_WEB_BIND:-127.0.0.1}:${FATIAO_WEB_PORT:-18790}:18790'),
    'generated compose must keep literal safe defaults for bracketed IPv6 binds'
  )

  const dockerSpaceDryDir = join(scratch, 'docker dry space')
  const dockerSpaceDry = run(bashBin, [
    installScript,
    '--dry-run',
    '--mode',
    'docker',
    '--dir',
    dockerSpaceDryDir,
    '--data-dir',
    join(scratch, 'docker dry space data')
  ])
  eq(dockerSpaceDry.status, 0, `docker space-path dry-run failed: ${dockerSpaceDry.stderr}`)
  const quotedDockerSpaceDryDir = shellQuote(dockerSpaceDryDir)
  check(
    dockerSpaceDry.stdout.includes(`(cd ${quotedDockerSpaceDryDir} && docker compose -f docker-compose.yml pull)`),
    'docker dry-run must shell-quote cd paths with spaces (pull)'
  )
  check(
    dockerSpaceDry.stdout.includes(`(cd ${quotedDockerSpaceDryDir} && docker compose -f docker-compose.yml up -d)`),
    'docker dry-run must shell-quote cd paths with spaces (up)'
  )

  // Native --no-start with systemd (temp patched copy): correct manager start command.
  const runSystemdNoStart = (label, uid) => {
    const systemdMarker = join(scratch, `${label}-run-systemd`)
    const tempEtcSystemd = join(scratch, `${label}-etc-systemd`)
    mkdirSync(systemdMarker, { recursive: true })
    mkdirSync(tempEtcSystemd, { recursive: true })
    const patched = read('deploy/linux/install.sh')
      .replaceAll('/run/systemd/system', systemdMarker)
      .replaceAll('/etc/systemd/system', tempEtcSystemd)
    const copyScript = join(scratch, `${label}-install.sh`)
    writeFileSync(copyScript, patched)
    chmodSync(copyScript, 0o755)
    const systemctlLog = join(scratch, `${label}-systemctl.log`)
    const fakebin = makeFakeBin(`${label}-bin`, { uid, systemctlLog })
    const home = join(scratch, `${label}-home`)
    mkdirSync(home, { recursive: true })
    const dir = join(scratch, `${label}-install`)
    const data = join(scratch, `${label}-data`)
    const res = run(
      bashBin,
      [
        copyScript,
        '--mode',
        'native',
        '--no-start',
        '--source-dir',
        fakeSource,
        '--dir',
        dir,
        '--data-dir',
        data,
        '--port',
        '19331'
      ],
      {
        env: fakeNativeEnv({
          PATH: fakebin,
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config')
        })
      }
    )
    eq(res.status, 0, `${label} --no-start failed: ${res.stderr}`)
    check(
      res.stdout.includes('Fatiao Agent is configured but not started.'),
      `${label} --no-start must say configured (not ready)`
    )
    check(!/Fatiao Agent is ready\./.test(res.stdout), `${label} --no-start must not claim ready`)
    const expectedStart = uid === 0
      ? 'Start manually with: systemctl start fatiao-agent.service'
      : 'Start manually with: systemctl --user start fatiao-agent.service'
    check(res.stdout.includes(expectedStart), `${label} --no-start must print the systemd start command`)
    check(
      !res.stdout.includes(`Start manually with: ${dir}/bin/fatiao-agent-web start`),
      `${label} --no-start must not tell systemd users to start a second launcher process`
    )
    const calls = existsSync(systemctlLog) ? readFileSync(systemctlLog, 'utf8') : ''
    check(calls.includes('enable fatiao-agent.service'), `${label} --no-start must enable the systemd unit`)
    check(!/\bstart\b/.test(calls), `${label} --no-start must not start systemd service`)
    const unitPath = uid === 0
      ? join(tempEtcSystemd, 'fatiao-agent.service')
      : join(home, '.config/systemd/user/fatiao-agent.service')
    check(existsSync(unitPath), `${label} --no-start must write the unit inside the temp location`)
  }
  runSystemdNoStart('systemd-root', 0)
  runSystemdNoStart('systemd-user', 1000)

  // Missing curl: health check skipped must not claim the service is ready.
  const nativeSkipBin = makeFakeBin('native-skip-bin')
  const nativeSkipHome = join(scratch, 'native-skip-home')
  mkdirSync(nativeSkipHome, { recursive: true })
  const nativeSkipDir = join(scratch, 'native-skip-install')
  const nativeSkipData = join(scratch, 'native-skip-data')
  const nativeSkip = run(
    bashBin,
    [
      installScript,
      '--mode',
      'native',
      '--source-dir',
      fakeSource,
      '--dir',
      nativeSkipDir,
      '--data-dir',
      nativeSkipData,
      '--bind',
      '127.0.0.1',
      '--port',
      '19332'
    ],
    {
      env: fakeNativeEnv({
        PATH: nativeSkipBin,
        HOME: nativeSkipHome,
        XDG_CONFIG_HOME: join(nativeSkipHome, '.config')
      })
    }
  )
  const pidFile = join(nativeSkipDir, 'run/fatiao-agent-web.pid')
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (Number.isInteger(pid) && pid > 0) spawnedPids.push(pid)
  }
  eq(nativeSkip.status, 0, `native skipped-health install failed: ${nativeSkip.stderr}`)
  check(
    `${nativeSkip.stdout}${nativeSkip.stderr}`.toLowerCase().includes('skipping health check'),
    'missing curl must report the skipped health check'
  )
  check(
    !/Fatiao Agent is ready\./.test(nativeSkip.stdout) &&
      !/Fatiao Agent has been started\./.test(nativeSkip.stdout),
    'skipped health check must not claim the service is ready'
  )
  check(
    nativeSkip.stdout.includes('health check was skipped'),
    'skipped health check must be visible in the access summary'
  )
} finally {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already exited
    }
  }
  for (const p of tmpPaths) {
    try {
      rmSync(p, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
}

if (failures.length > 0) {
  console.error(`deploy.selfcheck: ${failures.length} failure(s) across ${assertions} assertions:`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

console.log(`deploy.selfcheck: OK (${assertions} assertions)`)
