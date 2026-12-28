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

function healthTestCommand(text) {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('test:'))
  if (!line) return { raw: null, argv: null }
  const raw = line.slice('test:'.length).trim()
  let argv = null
  try {
    argv = JSON.parse(raw)
  } catch {
    argv = null
  }
  return { raw, argv }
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
  const dockerfileHealth = dockerfile.split('\n').find((line) => /\bCMD\s+curl\b/.test(line)) || ''
  eq(
    dockerfileHealth.trim(),
    "CMD curl --noproxy '*' -fsS http://127.0.0.1:${FATIAO_WEB_PORT:-18790}/api/health || exit 1",
    'Dockerfile healthcheck must ignore inherited proxies with curl --noproxy'
  )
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
  const composeHealth = healthTestCommand(compose)
  eq(
    composeHealth.raw,
    `["CMD-SHELL", "curl --noproxy '*' -fsS http://127.0.0.1:18790/api/health >/dev/null || exit 1"]`,
    'docker-compose.yml healthcheck must render exact proxy-safe CMD-SHELL JSON'
  )
  if (Array.isArray(composeHealth.argv)) {
    eq(composeHealth.argv[0], 'CMD-SHELL', 'docker-compose.yml healthcheck must use CMD-SHELL')
    eq(
      composeHealth.argv[1],
      "curl --noproxy '*' -fsS http://127.0.0.1:18790/api/health >/dev/null || exit 1",
      'docker-compose.yml healthcheck command must ignore inherited proxies'
    )
  } else {
    check(false, 'docker-compose.yml healthcheck test must be a JSON array')
  }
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
  // 9. Installer addressing, dry-run, no-start, systemd units, health status
  // -------------------------------------------------------------------------
  const secretToken = 'super-secret-token-227'
  const fakeSource = join(scratch, 'fake-source')
  mkdirSync(join(fakeSource, 'apps/desktop/out/web'), { recursive: true })
  writeFileSync(join(fakeSource, 'apps/desktop/out/web/server.cjs'), '// fixture\n')
  const writeExec = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755) }
  const mkHome = (base) => { const home = join(base, 'home'); mkdirSync(home, { recursive: true }); return home }
  const fakeEnv = (bin, home, extra = {}) => { const env = { ...process.env, PATH: bin, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...extra }; delete env.FATIAO_CHROMIUM_PATH; return env }
  const invoke = (script, args, env) => run(bashBin, [script, ...args], { env })
  const symlinkCmds = ['uname', 'rm', 'ln', 'mkdir', 'chmod', 'cat', 'pwd', 'sleep', 'dirname', 'nohup', 'tail', 'wc', 'mv', 'openssl', 'od', 'tr']
  const makeBin = (name, { uid, systemctlLog, dockerLog } = {}) => {
    const dir = join(scratch, name)
    mkdirSync(dir, { recursive: true })
    for (const cmd of symlinkCmds) { const src = findBin(cmd); if (src) symlinkSync(src, join(dir, cmd)) }
    symlinkSync(bashBin, join(dir, 'bash'))
    if (uid === undefined) { const idSrc = findBin('id'); if (idSrc) symlinkSync(idSrc, join(dir, 'id')) } else writeExec(join(dir, 'id'), `#!${shBin}\nprintf '%s\\n' ${uid}\n`)
    writeExec(join(dir, 'node'), `#!${shBin}\nif [ "\${1:-}" = "-v" ]; then echo v24.22.3; exit 0; fi\nexec sleep 30\n`)
    writeExec(join(dir, 'chromium'), `#!${shBin}\nexit 0\n`)
    if (systemctlLog) writeExec(join(dir, 'systemctl'), `#!${shBin}\nprintf '%s\\n' "$*" >> ${JSON.stringify(systemctlLog)}\nexit 0\n`)
    if (dockerLog) writeExec(join(dir, 'docker'), `#!${shBin}\nprintf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}\nif [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi\nexit 99\n`)
    return dir
  }
  const logOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  // Dry-run address matrix, URL formatting, publish mapping, token redaction.
  const addressCases = [
    ['127.0.0.1', '127.0.0.1', '127.0.0.1'], ['0.0.0.0', '127.0.0.1', '0.0.0.0'],
    ['::1', '[::1]', '[::1]'], ['[::1]', '[::1]', '[::1]'],
    ['::', '[::1]', '[::]'], ['2001:db8::5', '[2001:db8::5]', '[2001:db8::5]']
  ]
  for (const [bind, urlHost, publishHost] of addressCases) {
    const slug = bind.replace(/[^a-z0-9]/gi, '_')
    const dry = invoke(installScript, ['--dry-run', '--mode', 'docker', '--bind', bind, '--port', '19327', '--token', secretToken, '--dir', join(scratch, `addr-${slug}`), '--data-dir', join(scratch, `addr-data-${slug}`)])
    eq(dry.status, 0, `docker dry-run for --bind ${bind} failed: ${dry.stderr}`)
    check(dry.stdout.includes(`http://${urlHost}:19327/api/health`), `--bind ${bind} dry-run must use formatted health URL`)
    check(!dry.stdout.includes('http://::1:19327'), `--bind ${bind} dry-run must not emit unbracketed IPv6 URLs`)
    check(dry.stdout.includes(`publish: ${publishHost}:19327:18790`), `--bind ${bind} dry-run must report bracketed publish mapping`)
    check(dry.stdout.includes("--noproxy '*'"), `--bind ${bind} dry-run probe must use curl --noproxy`)
    check(!dry.stdout.includes(secretToken) && dry.stdout.includes('<provided> (redacted)'), `--bind ${bind} dry-run must redact a provided token`)
  }
  const nativeIpv6Dry = invoke(installScript, ['--dry-run', '--mode', 'native', '--bind', '::1', '--port', '19328', '--token', secretToken, '--source-dir', ROOT])
  eq(nativeIpv6Dry.status, 0, `native IPv6 dry-run failed: ${nativeIpv6Dry.stderr}`)
  check(nativeIpv6Dry.stdout.includes('http://[::1]:19328/api/health') && !nativeIpv6Dry.stdout.includes(secretToken), 'native IPv6 dry-run must bracket URL and redact token')
  check(invoke(installScript, ['--dry-run', '--mode', 'native']).stdout.includes('token: <auto-generated 32-char hex>'), 'dry-run without --token must show auto-generated token placeholder')
  for (const bind of ['', '[]']) {
    const empty = invoke(installScript, ['--dry-run', '--mode', 'native', '--bind', bind, '--dir', join(scratch, 'empty-bind')])
    check(empty.status !== 0, `--bind ${JSON.stringify(bind)} must be rejected`)
    check(`${empty.stderr}${empty.stdout}`.includes('--bind must not be empty'), `--bind ${JSON.stringify(bind)} must report an empty bind`)
  }
  // Docker no-start matrix: .env bind formatting, safe compose defaults, flags,
  // token persistence, normal/space instructions, and no daemon mutation.
  const dockerCases = [
    ['v4', '127.0.0.1', '127.0.0.1', 'docker-v4'], ['v4wild', '0.0.0.0', '0.0.0.0', 'docker v4 wild'],
    ['v6', '::1', '[::1]', 'docker-v6'], ['v6bracket', '[::1]', '[::1]', 'docker v6 bracket'],
    ['v6wild', '::', '[::]', 'docker-v6-wild'], ['v6wildbracket', '[::]', '[::]', 'docker v6 wild bracket']
  ]
  for (const [label, bind, envBind, dirName] of dockerCases) {
    const base = join(scratch, `docker-${label}`)
    const home = mkHome(base)
    const dir = join(base, dirName)
    const log = join(base, 'docker.log')
    const res = invoke(installScript, ['--mode', 'docker', '--no-start', '--bind', bind, '--port', '19329', '--dir', dir, '--data-dir', join(base, 'data')], fakeEnv(makeBin(`docker-bin-${label}`, { dockerLog: log }), home))
    eq(res.status, 0, `docker --no-start ${bind} failed: ${res.stderr}`)
    check(res.stdout.includes('Fatiao Agent is configured but not started.') && !/Fatiao Agent is ready\./.test(res.stdout), `docker ${bind} --no-start must be configured not ready`)
    const qdir = shellQuote(dir)
    check(res.stdout.includes(`Start manually with: (cd ${qdir} && docker compose -f docker-compose.yml up -d)`), `docker ${bind} --no-start must print compose start command`)
    check(res.stdout.includes(`Logs:  (cd ${qdir} && docker compose -f docker-compose.yml logs -f)`), `docker ${bind} access summary must quote compose logs command`)
    if (dirName.includes(' ')) check(!res.stdout.includes(`(cd ${dir} &&`), `docker ${bind} --no-start must not print an unquoted cd path`)
    const envText = readFileSync(join(dir, '.env'), 'utf8')
    const composeText = readFileSync(join(dir, 'docker-compose.yml'), 'utf8')
    const generatedToken = envText.match(/^FATIAO_WEB_TOKEN=(.+)$/m)?.[1] || ''
    check(/^[0-9a-f]{32}$/.test(generatedToken) && res.stdout.includes(`Token: ${generatedToken}`), `docker ${bind} must persist and print a 32-char hex token`)
    check(envText.includes(`FATIAO_WEB_BIND=${envBind}`) && envText.includes('FATIAO_WEB_PORT=19329'), `docker ${bind} .env must persist formatted bind and port`)
    check(composeText.includes('${FATIAO_WEB_BIND:-127.0.0.1}:${FATIAO_WEB_PORT:-18790}:18790'), `docker ${bind} compose must retain literal safe defaults`)
    check(!composeText.includes('19329') && (!envBind.startsWith('[') || !composeText.includes(envBind)), `docker ${bind} compose must not inject selected bind/port`)
    check(composeText.includes("--noproxy '*'"), `docker ${bind} compose healthcheck must use --noproxy`)
    const renderedHealth = healthTestCommand(composeText)
    eq(
      renderedHealth.raw,
      `["CMD-SHELL", "curl --noproxy '*' -fsS http://127.0.0.1:18790/api/health >/dev/null || exit 1"]`,
      `docker ${bind} rendered compose YAML healthcheck row must be exact`
    )
    check(
      Array.isArray(renderedHealth.argv) &&
        renderedHealth.argv[0] === 'CMD-SHELL' &&
        renderedHealth.argv[1] === "curl --noproxy '*' -fsS http://127.0.0.1:18790/api/health >/dev/null || exit 1",
      `docker ${bind} rendered compose healthcheck command must ignore inherited proxies`
    )
    const calls = logOf(log)
    check(!/\b(up|pull|run|start)\b/.test(calls), `docker ${bind} --no-start must not call compose up/pull/run: ${JSON.stringify(calls)}`)
  }
  const drySpaceDir = join(scratch, 'docker dry space')
  const drySpace = invoke(installScript, ['--dry-run', '--mode', 'docker', '--dir', drySpaceDir, '--data-dir', join(scratch, 'docker dry space data')], fakeEnv(makeBin('docker-dry-bin'), mkHome(join(scratch, 'docker-dry'))))
  eq(drySpace.status, 0, `docker space-path dry-run failed: ${drySpace.stderr}`)
  const qDrySpace = shellQuote(drySpaceDir)
  check(drySpace.stdout.includes(`(cd ${qDrySpace} && docker compose -f docker-compose.yml pull)`), 'docker dry-run must quote cd paths with spaces (pull)')
  check(drySpace.stdout.includes(`(cd ${qDrySpace} && docker compose -f docker-compose.yml up -d)`), 'docker dry-run must quote cd paths with spaces (up)')
  // Native dry-run background start command must use printf %q exactly like
  // --no-start, protecting spaces and shell punctuation without writing files.
  const nativeDryRunCases = [
    ['repro', '/tmp/a b', false],
    ['punct', join(scratch, "native dry run $HOME;touch pwn & 'quote' \"double\" (paren) #hash"), true]
  ]
  for (const [label, dir, checkNotCreated] of nativeDryRunCases) {
    const dry = invoke(installScript, ['--dry-run', '--mode', 'native', '--dir', dir])
    eq(dry.status, 0, `native ${label} dry-run failed: ${dry.stderr}`)
    const launcher = join(dir, 'bin/fatiao-agent-web')
    const prefix = '  else: '
    const suffix = '  # background PID + rotating log'
    const line = dry.stdout.split('\n').find((l) => l.startsWith(prefix)) || ''
    eq(
      line,
      `${prefix}${shellQuote(launcher)} start${suffix}`,
      `native ${label} dry-run must print the printf %q quoted background start command`
    )
    const command = line.startsWith(prefix) && line.endsWith(suffix) ? line.slice(prefix.length, -suffix.length) : ''
    check(Boolean(command), `native ${label} dry-run must include the background start command`)
    if (command) {
      eq(
        run(bashBin, ['-n', '-c', command]).status,
        0,
        `native ${label} dry-run background start command must be shell-parseable`
      )
    }
    if (checkNotCreated) check(!existsSync(dir), `native ${label} dry-run must not create install dir`)
  }
  // Native background no-start matrix: host normalization, bracketed URLs,
  // token persistence, quoted launcher for spaces, and no started PID.
  const nativeCases = [
    ['v6', 'native-v6', '::1', '::1', '[::1]', 19330], ['bracket', 'native-bracket', '[::1]', '::1', '[::1]', 19334],
    ['space', 'native space install', '[::1]', '::1', '[::1]', 19336], ['v4wild', 'native-v4wild', '0.0.0.0', '0.0.0.0', '127.0.0.1', 19337],
    ['v6wild', 'native-v6wild', '::', '::', '[::1]', 19338]
  ]
  for (const [label, dirName, bind, host, urlHost, port] of nativeCases) {
    const base = join(scratch, `native-${label}`)
    const home = mkHome(base)
    const dir = join(base, dirName)
    const res = invoke(installScript, ['--mode', 'native', '--no-start', '--source-dir', fakeSource, '--dir', dir, '--data-dir', join(base, 'data'), '--bind', bind, '--port', String(port)], fakeEnv(makeBin(`native-bin-${label}`), home))
    eq(res.status, 0, `native ${label} --no-start failed: ${res.stderr}`)
    check(res.stdout.includes('Fatiao Agent is configured but not started.') && !/Fatiao Agent is ready\./.test(res.stdout), `native ${label} --no-start must be configured not ready`)
    const launcher = join(dir, 'bin/fatiao-agent-web')
    check(res.stdout.includes(`Start manually with: ${shellQuote(launcher)} start`), `native ${label} --no-start must print quoted launcher start command`)
    check(res.stdout.includes(`http://${urlHost}:${port}/`), `native ${label} --no-start must print formatted access URL`)
    const envText = readFileSync(join(dir, 'env'), 'utf8')
    const generatedToken = envText.match(/FATIAO_WEB_TOKEN='([^']+)'/)?.[1] || ''
    check(/^[0-9a-f]{32}$/.test(generatedToken) && res.stdout.includes(`Token: ${generatedToken}`), `native ${label} must persist and print a 32-char hex token`)
    check(envText.includes(`FATIAO_WEB_HOST='${host}'`), `native ${label} env must persist normalized host ${host}`)
    if (bind.includes('[')) check(!envText.includes("FATIAO_WEB_HOST='["), `native ${label} env must not persist a bracketed host`)
    if (dirName.includes(' ')) {
      check(!res.stdout.includes(`Start manually with: ${launcher} start`), 'native space path must not print an unquoted launcher')
      const line = res.stdout.split('\n').find((l) => l.startsWith('Start manually with: ')) || ''
      eq(run(bashBin, ['-n', '-c', line.slice('Start manually with: '.length)]).status, 0, 'native space launcher command must be shell-parseable')
    }
    if (bind === '0.0.0.0') check(res.stdout.includes(`Bind:  0.0.0.0:${port} (put an HTTPS reverse proxy`), 'native IPv4 wildcard must warn about reverse proxy')
    if (bind === '::') check(res.stdout.includes(`Bind:  [::]:${port} (put an HTTPS reverse proxy`), 'native IPv6 wildcard must warn about reverse proxy')
    check(!existsSync(join(dir, 'run/fatiao-agent-web.pid')), `native ${label} --no-start must not start a background process`)
  }
  // Systemd unit matrix: run real install.sh from a temp copy with patched
  // detection/unit-dir paths, fake systemctl flags, root/user + no-start/start.
  const patchSystemd = (base) => {
    const marker = join(base, 'run-systemd'); mkdirSync(marker, { recursive: true })
    const etcDir = join(base, 'etc-systemd'); const script = join(base, 'install.sh')
    writeExec(script, readFileSync(installScript, 'utf8').replaceAll('/run/systemd/system', marker).replaceAll('/etc/systemd/system', etcDir))
    return { script, etcDir }
  }
  const escPct = (s) => s.replaceAll('%', '%%')
  const expectedUnit = (mode, launcher, appDir, envFile) => `[Unit]\nDescription=Fatiao Agent WebUI\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nEnvironmentFile=${escPct(envFile)}\nExecStart="${escPct(launcher)}" foreground\nWorkingDirectory=${escPct(appDir)}\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=${mode === 'system' ? 'multi-user.target' : 'default.target'}\n`
  const pathFixtures = [['spaces', 'my test install'], ['normal', 'plain-install'], ['percent', 'normal-%s-100%']]
  for (const [pathName, dirName] of pathFixtures) {
    for (const mode of ['system', 'user']) {
      for (const noStart of [false, true]) {
        const label = `${pathName}-${mode}-${noStart ? 'nostart' : 'start'}`
        const base = join(scratch, `sys-${label}`)
        const home = mkHome(base)
        const { script, etcDir } = patchSystemd(base)
        const log = join(base, 'systemctl.log')
        const bin = makeBin(`sys-bin-${label}`, { uid: mode === 'system' ? 0 : 1000, systemctlLog: log })
        const dir = join(base, dirName)
        const args = ['--mode', 'native', '--source-dir', fakeSource, '--dir', dir, '--data-dir', join(base, 'data'), '--port', '19331', ...(noStart ? ['--no-start'] : [])]
        const res = invoke(script, args, fakeEnv(bin, home))
        eq(res.status, 0, `${label} install failed: ${res.stderr}`)
        const launcher = join(dir, 'bin/fatiao-agent-web')
        const appDir = join(dir, 'app')
        const envFile = join(dir, 'env')
        const unitFile = mode === 'system' ? join(etcDir, 'fatiao-agent.service') : join(home, '.config/systemd/user/fatiao-agent.service')
        check(existsSync(unitFile), `${label} must write unit inside temp location`)
        const unit = existsSync(unitFile) ? readFileSync(unitFile, 'utf8') : ''
        eq(unit, expectedUnit(mode, launcher, appDir, envFile), `${label} generated unit must escape paths correctly`)
        const lines = unit.split('\n')
        const envLine = lines.find((l) => l.startsWith('EnvironmentFile=')) || ''
        const workLine = lines.find((l) => l.startsWith('WorkingDirectory=')) || ''
        const execLine = lines.find((l) => l.startsWith('ExecStart=')) || ''
        eq(envLine, `EnvironmentFile=${escPct(envFile)}`, `${label} EnvironmentFile must be unquoted with %% specifiers`)
        eq(workLine, `WorkingDirectory=${escPct(appDir)}`, `${label} WorkingDirectory must be unquoted with %% specifiers`)
        eq(execLine, `ExecStart="${escPct(launcher)}" foreground`, `${label} ExecStart must quote executable and escape %% specifiers`)
        check(!envLine.includes("'") && !workLine.includes("'"), `${label} env/work paths must not use shell single quotes`)
        if (pathName === 'percent') check(!unit.includes(`${dirName}/`) && unit.includes('normal-%%s-100%%'), `${label} must double percent specifiers`)
        if (pathName === 'spaces') check(execLine.includes(`"${escPct(launcher)}"`), `${label} spaced executable must stay one quoted argv[0]`)
        const userFlag = mode === 'system' ? '' : '--user '
        eq(logOf(log), `${userFlag}daemon-reload\n${userFlag}enable ${noStart ? '' : '--now '}fatiao-agent.service\n`, `${label} systemctl flags must be correct`)
        check(res.stdout.includes(`Service mode: systemd ${mode} unit`), `${label} must identify systemd ${mode} unit`)
        if (noStart) {
          check(res.stdout.includes('Fatiao Agent is configured but not started.') && !/Fatiao Agent is ready\./.test(res.stdout), `${label} must report configured not ready`)
          check(res.stdout.includes(`Start manually with: systemctl ${userFlag}start fatiao-agent.service`), `${label} must print systemd manager start command`)
          check(!res.stdout.includes(`Start manually with: ${launcher} start`), `${label} must not suggest a second launcher process`)
        }
      }
    }
  }
  // Unsupported unit path characters fail before writing any unit or calling systemctl.
  const badPaths = [['quote', 'bad"quote', /unsupported path character/i], ['singlequote', "bad'quote", /unsupported path character/i], ['backslash', 'bad\\slash', /unsupported path character/i], ['newline', 'bad\nline', /unsupported control character/i]]
  for (const [name, dirName, pattern] of badPaths) {
    const base = join(scratch, `bad-${name}`)
    const home = mkHome(base)
    const { script, etcDir } = patchSystemd(base)
    const log = join(base, 'systemctl.log')
    const bin = makeBin(`bad-bin-${name}`, { uid: 0, systemctlLog: log })
    const res = invoke(script, ['--mode', 'native', '--no-start', '--source-dir', fakeSource, '--dir', join(base, dirName), '--data-dir', join(base, 'data')], fakeEnv(bin, home))
    const combined = `${res.stdout}\n${res.stderr}`
    check(res.status !== 0, `invalid ${name}: unsupported path must fail`)
    check(pattern.test(combined), `invalid ${name}: failure must explain unsupported path: ${combined.trim()}`)
    check(!existsSync(join(etcDir, 'fatiao-agent.service')), `invalid ${name}: must not write a unit`)
    eq(logOf(log), '', `invalid ${name}: must not invoke systemctl`)
  }
  // Missing curl: background start succeeds, warns, never claims ready.
  const noCurlBase = join(scratch, 'no-curl')
  const noCurlHome = mkHome(noCurlBase)
  const noCurlDir = join(noCurlBase, 'install')
  const noCurl = invoke(installScript, ['--mode', 'native', '--source-dir', fakeSource, '--dir', noCurlDir, '--data-dir', join(noCurlBase, 'data'), '--bind', '127.0.0.1', '--port', '19332'], fakeEnv(makeBin('no-curl-bin'), noCurlHome))
  const pidFile = join(noCurlDir, 'run/fatiao-agent-web.pid')
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (Number.isInteger(pid) && pid > 0) spawnedPids.push(pid)
  }
  eq(noCurl.status, 0, `missing-curl native install failed: ${noCurl.stderr}`)
  check(`${noCurl.stdout}${noCurl.stderr}`.toLowerCase().includes('skipping health check'), 'missing curl must report skipped health check')
  check(!/Fatiao Agent is ready\./.test(noCurl.stdout) && !/Fatiao Agent has been started\./.test(noCurl.stdout), 'skipped health check must not claim ready')
  check(noCurl.stdout.includes('health check was skipped'), 'skipped health check must be visible in access summary')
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
