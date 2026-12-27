#!/usr/bin/env node
// deploy/linux/systemdPaths.selfcheck.mjs
//
// WHY THIS GATE EXISTS
// install.sh writes systemd system and user units whose paths come from --dir.
// Spaces used to split the ExecStart executable (systemd-analyze verify reports
// "/.../my is not executable"), and literal % in paths must be doubled so
// systemd does not expand them as specifiers. EnvironmentFile=/WorkingDirectory=
// are single path values (shell/systemd quotes are not stripped there), while
// ExecStart= needs quoted argv[0]. Unsupported executable-path characters must
// fail loudly before any unit or systemctl action.
//
// run: node deploy/linux/systemdPaths.selfcheck.mjs
// pure node + bash; captures real generated units in temp dirs with a fake
// systemctl/PATH and patched unit directories, never touching host systemd.

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const INSTALL_SH = join(HERE, 'install.sh')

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

function findBash() {
  for (const p of ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']) {
    if (existsSync(p)) return p
  }
  return 'bash'
}
function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}
function extractFunction(source, name) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `${name}() {`)
  if (start < 0) throw new Error(`function not found: ${name}`)
  let end = start + 1
  while (end < lines.length && lines[end] !== '}') end += 1
  if (end >= lines.length) throw new Error(`unterminated function: ${name}`)
  return lines.slice(start, end + 1).join('\n')
}

const bashBin = findBash()
const scratch = mkdtempSync(join(tmpdir(), 'fatiao-systemd-paths-'))

try {
  const installSource = readFileSync(INSTALL_SH, 'utf8')
  const fnSource = extractFunction(installSource, 'install_native_systemd_or_background')
  check(fnSource.includes('EnvironmentFile='), 'extracted installer function must define a unit')
  check(fnSource.includes('/run/systemd/system'), 'extracted installer function must detect systemd')
  check(fnSource.includes('/etc/systemd/system'), 'extracted installer function must select system unit dir')

  // Redirect the two host locations the function hardcodes (the /run/systemd
  // system check and the root unit directory) into per-case temp dirs. All
  // unit-generation code, escaping, and enable semantics stay verbatim.
  const patchedFn = fnSource
    .replaceAll('/run/systemd/system', '"${FAKE_RUN_SYSTEMD}"')
    .replaceAll('/etc/systemd/system', '${FAKE_ETC_SYSTEMD}')

  const fakeBin = join(scratch, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const systemctl = join(fakeBin, 'systemctl')
  writeFileSync(
    systemctl,
    `#!${bashBin}\nprintf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"\nexit 0\n`,
    'utf8'
  )
  chmodSync(systemctl, 0o755)

  function escapedPath(value) {
    return value.replaceAll('%', '%%')
  }
  function expectedUnit(mode, launcher, appDir, envFile) {
    const wantedBy = mode === 'system' ? 'multi-user.target' : 'default.target'
    return `[Unit]
Description=Fatiao Agent WebUI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${escapedPath(envFile)}
ExecStart="${escapedPath(launcher)}" foreground
WorkingDirectory=${escapedPath(appDir)}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=${wantedBy}
`
  }

  function runHarness({ caseName, mode, noStart, installDir, expectFailure = false }) {
    const caseDir = join(scratch, caseName)
    mkdirSync(caseDir, { recursive: true })
    const home = join(caseDir, 'home')
    const fakeRunSystemd = join(caseDir, 'run-systemd')
    const fakeEtcSystemd = join(caseDir, 'etc-systemd-system')
    const logFile = join(caseDir, 'systemctl.log')
    const harness = join(caseDir, 'harness.sh')
    mkdirSync(home, { recursive: true })
    mkdirSync(fakeRunSystemd, { recursive: true })

    const launcher = join(installDir, 'bin/fatiao-agent-web')
    const appDir = join(installDir, 'app')
    const envFile = join(installDir, 'env')
    const script = `#!/usr/bin/env bash
set -euo pipefail
die() {
  echo "ERROR: $*" >&2
  exit 1
}
${patchedFn}

IS_ROOT=${mode === 'system' ? 1 : 0}
NO_START=${noStart ? 1 : 0}
install_native_systemd_or_background ${shq(launcher)} ${shq(appDir)} ${shq(envFile)}
`
    writeFileSync(harness, script, 'utf8')
    const result = spawnSync(bashBin, [harness], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
        HOME: home,
        FAKE_RUN_SYSTEMD: fakeRunSystemd,
        FAKE_ETC_SYSTEMD: fakeEtcSystemd,
        SYSTEMCTL_LOG: logFile
      }
    })
    if (expectFailure) {
      check(result.status !== 0, `${caseName}: unsupported path must fail`)
      return { ...result, launcher, appDir, envFile, home, fakeEtcSystemd, logFile, caseDir }
    }
    eq(result.status, 0, `${caseName}: install_native_systemd_or_background must succeed: ${result.stderr || result.stdout}`)
    const unitFile =
      mode === 'system'
        ? join(fakeEtcSystemd, 'fatiao-agent.service')
        : join(home, '.config/systemd/user/fatiao-agent.service')
    check(existsSync(unitFile), `${caseName}: expected unit file ${unitFile}`)
    const unit = existsSync(unitFile) ? readFileSync(unitFile, 'utf8') : ''
    return { ...result, unit, unitFile, launcher, appDir, envFile, home, fakeEtcSystemd, logFile, caseDir }
  }

  const pathFixtures = [
    { name: 'spaces', dirName: 'my test install', noStart: false },
    { name: 'normal', dirName: 'plain-install', noStart: true },
    { name: 'percent', dirName: 'normal-%s-100%', noStart: false }
  ]

  for (const fixture of pathFixtures) {
    for (const mode of ['system', 'user']) {
      const caseName = `${fixture.name}-${mode}`
      const installDir = join(scratch, 'installs', fixture.name, fixture.dirName)
      const run = runHarness({
        caseName,
        mode,
        noStart: fixture.noStart,
        installDir
      })
      const expected = expectedUnit(mode, run.launcher, run.appDir, run.envFile)
      eq(run.unit, expected, `${caseName}: generated unit must escape paths correctly`)

      const lines = run.unit.split('\n')
      const envLine = lines.find((line) => line.startsWith('EnvironmentFile=')) || ''
      const workLine = lines.find((line) => line.startsWith('WorkingDirectory=')) || ''
      const execLine = lines.find((line) => line.startsWith('ExecStart=')) || ''
      eq(
        envLine,
        `EnvironmentFile=${escapedPath(run.envFile)}`,
        `${caseName}: EnvironmentFile must be an unquoted path value with %% specifiers`
      )
      eq(
        workLine,
        `WorkingDirectory=${escapedPath(run.appDir)}`,
        `${caseName}: WorkingDirectory must be an unquoted path value with %% specifiers`
      )
      eq(
        execLine,
        `ExecStart="${escapedPath(run.launcher)}" foreground`,
        `${caseName}: ExecStart must quote the executable and escape %% specifiers`
      )
      check(!envLine.includes("'"), `${caseName}: EnvironmentFile must not use shell single quotes`)
      check(!workLine.includes("'"), `${caseName}: WorkingDirectory must not use shell single quotes`)
      if (fixture.name === 'percent') {
        check(!run.unit.includes(`${fixture.dirName}/`), `${caseName}: raw unescaped percent path must not leak into unit`)
        check(run.unit.includes('normal-%%s-100%%'), `${caseName}: literal percent specifiers must be doubled`)
      }
      if (fixture.name === 'spaces') {
        check(execLine.includes(`"${run.launcher}"`), `${caseName}: spaced executable path must stay one quoted argv[0]`)
      }

      const expectedLog =
        mode === 'system'
          ? fixture.noStart
            ? 'daemon-reload\nenable fatiao-agent.service\n'
            : 'daemon-reload\nenable --now fatiao-agent.service\n'
          : fixture.noStart
            ? '--user daemon-reload\n--user enable fatiao-agent.service\n'
            : '--user daemon-reload\n--user enable --now fatiao-agent.service\n'
      const log = existsSync(run.logFile) ? readFileSync(run.logFile, 'utf8') : ''
      eq(log, expectedLog, `${caseName}: systemctl enable semantics must be preserved`)
      check(
        run.stdout.includes(mode === 'system' ? 'systemd system unit' : 'systemd user unit'),
        `${caseName}: service mode output must identify ${mode} unit`
      )
    }
  }

  // Unsupported characters in executable paths are rejected by systemd itself;
  // the installer must fail clearly before writing any unit or invoking systemctl.
  const invalidFixtures = [
    {
      name: 'quote',
      dirName: 'bad"quote',
      pattern: /unsupported path character/i
    },
    {
      name: 'backslash',
      dirName: 'bad\\slash',
      pattern: /unsupported path character/i
    },
    {
      name: 'control-newline',
      dirName: 'bad\nline',
      pattern: /unsupported control character/i
    }
  ]
  for (const invalid of invalidFixtures) {
    const caseName = `invalid-${invalid.name}`
    const installDir = join(scratch, 'invalid-installs', invalid.name, invalid.dirName)
    const result = runHarness({
      caseName,
      mode: 'system',
      noStart: false,
      installDir,
      expectFailure: true
    })
    const combined = `${result.stdout || ''}\n${result.stderr || ''}`
    check(invalid.pattern.test(combined), `${caseName}: failure must explain unsupported path (got: ${combined.trim()})`)
    check(!existsSync(join(result.fakeEtcSystemd, 'fatiao-agent.service')), `${caseName}: invalid path must not write a unit`)
    const log = existsSync(result.logFile) ? readFileSync(result.logFile, 'utf8') : ''
    eq(log, '', `${caseName}: invalid path must not invoke systemctl`)
  }
} finally {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

if (failures.length > 0) {
  console.error(`systemdPaths.selfcheck: ${failures.length} failure(s) across ${assertions} assertions:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log(`systemdPaths.selfcheck: OK (${assertions} assertions)`)
