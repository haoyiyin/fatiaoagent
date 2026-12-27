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
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync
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

try {
  const bashBin = findBin('bash') || 'bash'
  const shBin = findBin('sh') || 'sh'
  const installScript = join(HERE, 'install.sh')
  const entrypointScript = join(HERE, 'entrypoint.sh')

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
} finally {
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
