#!/usr/bin/env node
// ciGateWorkflow.selfcheck.mjs — pins the PR CI workflow and its `CI Gate` verdict.
//
// WHY
//   `ci-gate` is the single required status check on this repository. If the
//   workflow silently stops running on a class of pull requests (a `paths:`
//   filter, a `branches:` filter on `pull_request`, a login-gated job, a shallow
//   checkout that makes the aggregated job unrunnable) then every future change
//   merges unverified — and nothing in the product test suite would notice.
//   Equally, the change classifier is the only thing standing between "docs-only
//   PR" and "the whole desktop lane runs": an over-broad docs allowlist would let
//   a code change skip typecheck/build/selfchecks. This gate therefore asserts
//
//     1. `.github/workflows/ci.yml` structure: no path/branch filters on
//        `pull_request`, full history, real verification jobs, and an `CI Gate`
//        aggregator that runs on `always()` and inspects `needs.*.result`;
//        `linux-webui.yml` and `release.yml` still exist with their `v*` tag
//        triggers (client release path untouched).
//     2. `classifyChanges()` semantics: docs-only vs code, fail-closed on an
//        empty diff or a git error, fail-closed on non-PR events, and a real
//        three-dot diff in a throwaway repository so stacked PRs are classified
//        against their own merge base.
//     3. Negative controls for `checkDocsAndWorkflows()`: a conflict marker and a
//        private-key header must fail; clean text must pass; an empty target list
//        must fail closed rather than pass vacuously.
//     4. `desktop-ci` stages the two gitignored Linux build payloads —
//        `resources/office/linux-x64` and `resources/plugins/knowledge/vendor` —
//        BEFORE `run-selfchecks.mjs`. Both are build outputs, not commits, and
//        six selfchecks (officeCli, legacyImport, officeFidelityPdf, and
//        kb-node/contract, kb-node/embed, kb-node/parse) fail without them. A
//        workflow that skips staging turns those six red for reasons that have
//        nothing to do with the pull request, so the bootstrap lane pins the
//        staging steps AND their ordering here.
//     5. `run-selfchecks.mjs` still discovers channel-plugin and deploy
//        selfchecks, discovers `*.selfcheck.ts` via `walkTs`, runs those files
//        once under `node --import tsx`, and keeps its anti-empty guard
//        (`files.length === 0 || passed === 0`).
//
// RUNTIME: plain `node` (js-yaml from the repo's node_modules, git for the
// stacked-PR fixture). Run from the repo root:
//   node apps/desktop/scripts/ciGateWorkflow.selfcheck.mjs

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import yaml from 'js-yaml';

import { classifyChanges, classifyRange, isDocsPath } from './ci-classify.mjs';
import { checkDocsAndWorkflows } from './ci-docs-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');

let checks = 0;
function check(label, fn) {
  fn();
  checks++;
  console.log(`ok ${checks} - ${label}`);
}

const readText = (rel) => readFileSync(join(REPO, rel), 'utf8');
const loadYaml = (rel) => yaml.load(readText(rel));

/** `on:` may load as the key `on` (YAML 1.2) or `true` (YAML 1.1). */
function triggersOf(doc) {
  return doc.on ?? doc.true ?? {};
}

function stepsOf(job) {
  return Array.isArray(job?.steps) ? job.steps : [];
}

function checkoutOf(job) {
  return stepsOf(job).find((s) => String(s.uses || '').startsWith('actions/checkout'));
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return (r.stdout || '').trim();
}

/** Commit with an inline identity so no global git config is required. */
function commit(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=CI', '-c', 'user.email=ci', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

// ── 1. Workflow structure ───────────────────────────────────────────────────
{
  const ci = loadYaml('.github/workflows/ci.yml');
  check('ci.yml is valid YAML with name: CI', () => assert.equal(ci.name, 'CI'));

  const on = triggersOf(ci);
  check('ci.yml triggers on pull_request', () => assert.notEqual(on.pull_request, undefined));

  check('pull_request has no branches / paths / paths-ignore filters', () => {
    const pr = on.pull_request === null ? {} : on.pull_request;
    for (const banned of ['branches', 'branches-ignore', 'paths', 'paths-ignore']) {
      assert.equal(pr[banned], undefined, `pull_request must not declare ${banned}`);
    }
  });

  check('pull_request types cover opened, synchronize, reopened, ready_for_review', () => {
    const types = (on.pull_request === null ? {} : on.pull_request).types;
    assert.ok(Array.isArray(types), 'pull_request.types must be a list');
    for (const t of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
      assert.ok(types.includes(t), `missing pull_request type ${t}`);
    }
  });

  check('push triggers on main', () => {
    const branches = on.push?.branches;
    assert.ok(Array.isArray(branches) && branches.includes('main'), 'push.branches must include main');
  });

  check('workflow_dispatch is available', () => assert.notEqual(on.workflow_dispatch, undefined));

  check('permissions are read-only contents', () => assert.equal(ci.permissions?.contents, 'read'));

  check('ELECTRON_SKIP_BINARY_DOWNLOAD is 1', () =>
    assert.equal(String(ci.env?.ELECTRON_SKIP_BINARY_DOWNLOAD), '1'),
  );

  check('concurrency cancels superseded pull-request runs', () => {
    assert.ok(ci.concurrency, 'ci.yml must declare concurrency');
    assert.deepEqual(Object.keys(ci.concurrency).sort(), ['cancel-in-progress', 'group']);
  });

  for (const jobId of ['docs-check', 'desktop-ci']) {
    check(`${jobId} checks out full history (fetch-depth: 0)`, () => {
      const co = checkoutOf(ci.jobs?.[jobId]);
      assert.ok(co, `${jobId} must run actions/checkout`);
      assert.equal(String(co.with?.['fetch-depth']), '0');
    });
  }

  check('desktop-ci builds desktop and web-server BEFORE run-selfchecks.mjs', () => {
    const runs = stepsOf(ci.jobs?.['desktop-ci']).map((s) => String(s.run || ''));
    const idx = (needle) => runs.findIndex((r) => r.includes(needle));
    const build = idx('fatiao-desktop run build');
    const web = idx('fatiao-desktop run build:web-server');
    const selfchecks = idx('run-selfchecks.mjs');
    assert.ok(build >= 0, 'desktop-ci must build the desktop bundle');
    assert.ok(web >= 0, 'desktop-ci must build the WebUI server');
    assert.ok(selfchecks >= 0, 'desktop-ci must run run-selfchecks.mjs');
    assert.ok(build < selfchecks, 'build must run before selfchecks');
    assert.ok(web < selfchecks, 'build:web-server must run before selfchecks');
  });

  check('desktop-ci runs typecheck and the worker startup smoke test', () => {
    const runs = stepsOf(ci.jobs?.['desktop-ci']).map((s) => String(s.run || '')).join('\n');
    assert.ok(runs.includes('typecheck:desktop'), 'missing pnpm typecheck:desktop');
    assert.ok(runs.includes('agentWorker.js'), 'missing worker startup smoke test');
    assert.ok(runs.includes('"type":"ready"'), 'smoke test must assert the ready frame');
  });

  check('desktop-ci stages the office engine and KB-Node payloads BEFORE run-selfchecks.mjs', () => {
    const steps = stepsOf(ci.jobs?.['desktop-ci']);
    const runs = steps.map((s) => String(s.run || ''));
    const idx = (needle) => runs.findIndex((r) => r.includes(needle));
    const office = runs.findIndex((r) => /stage-office-engine\.mjs\s+--platform\s+linux-x64/.test(r));
    const kbNode = runs.findIndex((r) => /stage-kb-node\.mjs\s+--platform\s+linux-x64/.test(r));
    const selfchecks = idx('run-selfchecks.mjs');

    assert.ok(office >= 0, 'desktop-ci must stage the office engine: stage-office-engine.mjs --platform linux-x64');
    assert.ok(kbNode >= 0, 'desktop-ci must stage the KB-Node payload: stage-kb-node.mjs --platform linux-x64');
    assert.ok(selfchecks >= 0, 'desktop-ci must run run-selfchecks.mjs');
    assert.ok(office < selfchecks, 'stage-office-engine.mjs must run BEFORE run-selfchecks.mjs');
    assert.ok(kbNode < selfchecks, 'stage-kb-node.mjs must run BEFORE run-selfchecks.mjs');

    // Both staging steps need the payload directories those selfchecks read.
    const officeStep = steps[office];
    const kbStep = steps[kbNode];
    assert.ok(
      officeStep && officeStep.name && /office/i.test(String(officeStep.name)),
      'the office staging step must be named after the office engine payload',
    );
    assert.ok(
      kbStep && kbStep.name && /kb/i.test(String(kbStep.name)),
      'the KB-Node staging step must be named after the KB-Node payload',
    );

    // The KB-Node tree is large, so it is cached and staged with bounded
    // retries (HuggingFace/npm hiccups must not flake CI). It must never skip:
    // the last attempt exits non-zero.
    const cache = steps.find((s) => String(s.uses || '').startsWith('actions/cache'));
    assert.ok(cache, 'desktop-ci must cache the staged KB-Node payload');
    assert.equal(cache.id, 'cache-kb-node');
    const cachePath = String(cache.with?.path || '');
    assert.ok(
      cachePath.includes('resources/plugins/knowledge/vendor'),
      `KB-Node cache path must target resources/plugins/knowledge/vendor, got ${JSON.stringify(cachePath)}`,
    );
    assert.match(
      String(cache.with?.key || ''),
      /stage-kb-node\.mjs/,
      'the KB-Node cache key must hash stage-kb-node.mjs',
    );

    const kbScript = String(kbStep.run || '');
    assert.ok(kbStep.env, 'the KB-Node step must receive the cache verdict via env, not inline interpolation');
    assert.equal(String(kbStep.env.CACHE_HIT), '${{ steps.cache-kb-node.outputs.cache-hit }}');
    assert.ok(!kbScript.includes('${{'), 'no ${{ }} interpolation inside the KB-Node run script');
    assert.match(kbScript, /stage-kb-node\.mjs --verify/, 'a cache hit must be verified, not trusted');
    assert.match(kbScript, /attempts?/i, 'the KB-Node step must report bounded retry attempts');
    assert.match(kbScript, /exit 1/, 'the KB-Node step must fail hard instead of skipping');

    // The tracked-resource scans stay ahead of staging (package.json order), so
    // privacy-scan.mjs never walks the ~460 MB staged vendor tree.
    const privacy = runs.findIndex((r) => r.includes('privacy-scan.mjs'));
    const noBundle = runs.findIndex((r) => r.includes('check-no-kb-bundle.mjs'));
    assert.ok(privacy >= 0, 'desktop-ci must run privacy-scan.mjs');
    assert.ok(noBundle >= 0, 'desktop-ci must run check-no-kb-bundle.mjs');
    assert.ok(privacy < office, 'privacy-scan.mjs must run before the office payload is staged');
    assert.ok(privacy < kbNode, 'privacy-scan.mjs must run before the KB-Node payload is staged');
    assert.ok(noBundle < office, 'check-no-kb-bundle.mjs must run before the office payload is staged');
    assert.ok(noBundle < kbNode, 'check-no-kb-bundle.mjs must run before the KB-Node payload is staged');
  });

  check('ci-gate is the aggregated always() gate over all three jobs', () => {
    const gate = ci.jobs?.['ci-gate'];
    assert.ok(gate, 'missing ci-gate job');
    assert.equal(gate.name, 'CI Gate');
    assert.equal(gate.if, 'always()');
    assert.deepEqual(gate.needs, ['changes', 'docs-check', 'desktop-ci']);
    const script = stepsOf(gate).map((s) => String(s.run || '')).join('\n');
    for (const needle of ['CHANGES_RESULT', 'RUN_DOCS', 'RUN_DESKTOP', 'DOCS_RESULT', 'DESKTOP_RESULT', 'executed']) {
      assert.ok(script.includes(needle), `ci-gate verdict must consider ${needle}`);
    }
    for (const needle of ['skipped', 'failure', 'cancelled']) {
      assert.ok(script.includes(needle), `ci-gate must reject a '${needle}' desktop result`);
    }
    assert.ok(script.includes('executed" -lt 1'), 'ci-gate must assert at least one executed job');
    const env = gate.env || {};
    assert.equal(String(env.CHANGES_RESULT), '${{ needs.changes.result }}');
  });

  check('docs-check runs the plain-node gates without installing dependencies', () => {
    const script = stepsOf(ci.jobs?.['docs-check']).map((s) => String(s.run || '')).join('\n');
    for (const needle of [
      'ci-docs-check.mjs',
      'agentsMdCommitRefs.selfcheck.mjs',
      'privacy-scan.mjs',
      'check-no-kb-bundle.mjs',
    ]) {
      assert.ok(script.includes(needle), `docs-check must run ${needle}`);
    }
    assert.ok(!script.includes('pnpm install'), 'docs-check must not install dependencies');
  });

  // Untouched sibling workflows: the release path must keep working.
  const linuxWebui = loadYaml('.github/workflows/linux-webui.yml');
  const release = loadYaml('.github/workflows/release.yml');
  check('linux-webui.yml keeps its name and v* tag trigger', () => {
    assert.equal(linuxWebui.name, 'Linux WebUI');
    assert.ok(triggersOf(linuxWebui).push?.tags?.includes('v*'));
  });
  check('release.yml keeps its name and v* tag trigger', () => {
    assert.equal(release.name, 'Release');
    assert.ok(triggersOf(release).push?.tags?.includes('v*'));
  });

  // The aggregate verdict is the merge gate, so its bash logic is executed here
  // against a needs-matrix instead of only being substring-matched above.
  const gateScript = stepsOf(ci.jobs?.['ci-gate']).map((s) => String(s.run || '')).join('\n');
  const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
  if (!hasBash) {
    console.log(`skip - gate verdict simulation (no bash on ${process.platform})`);
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-ci-gate-'));
    try {
      const scriptPath = join(dir, 'gate.sh');
      const summaryPath = join(dir, 'summary.md');
      writeFileSync(scriptPath, gateScript, 'utf8');
      const verdict = (env) => {
        const r = spawnSync('bash', [scriptPath], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath, ...env },
        });
        return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
      };
      const base = { CHANGES_RESULT: 'success', REASON: 'test' };

      check('gate passes a code PR where every requested lane succeeded', () => {
        const r = verdict({ ...base, RUN_DOCS: 'true', RUN_DESKTOP: 'true', DOCS_RESULT: 'success', DESKTOP_RESULT: 'success' });
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /CI Gate: PASS \(executed=2/);
      });
      check('gate passes a docs-only PR (desktop skipped by design)', () => {
        const r = verdict({ ...base, RUN_DOCS: 'true', RUN_DESKTOP: 'false', DOCS_RESULT: 'success', DESKTOP_RESULT: 'skipped' });
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /CI Gate: PASS \(executed=1/);
      });
      check('gate fails when only the classifier succeeded and no verification job ran', () => {
        const r = verdict({ ...base, RUN_DOCS: '', RUN_DESKTOP: '', DOCS_RESULT: 'skipped', DESKTOP_RESULT: 'skipped' });
        assert.equal(r.status, 1, `expected a red gate, got ${r.status}: ${r.out}`);
        assert.match(r.out, /::error::/);
      });
      for (const [label, env] of [
        ['desktop-ci skipped although requested', { RUN_DOCS: 'true', RUN_DESKTOP: 'true', DOCS_RESULT: 'success', DESKTOP_RESULT: 'skipped' }],
        ['desktop-ci cancelled', { RUN_DOCS: 'true', RUN_DESKTOP: 'true', DOCS_RESULT: 'success', DESKTOP_RESULT: 'cancelled' }],
        ['docs lane failed', { RUN_DOCS: 'true', RUN_DESKTOP: 'false', DOCS_RESULT: 'failure', DESKTOP_RESULT: 'skipped' }],
        ['docs lane never requested', { RUN_DOCS: 'false', RUN_DESKTOP: 'false', DOCS_RESULT: 'skipped', DESKTOP_RESULT: 'skipped' }],
        ['classifier job failed', { CHANGES_RESULT: 'failure', RUN_DOCS: '', RUN_DESKTOP: '', DOCS_RESULT: 'skipped', DESKTOP_RESULT: 'skipped' }],
      ]) {
        check(`gate fails when ${label}`, () => {
          const r = verdict({ ...base, ...env });
          assert.equal(r.status, 1, `expected a red gate, got ${r.status}: ${r.out}`);
          assert.match(r.out, /::error::/);
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ── 2. Classification behaviour ─────────────────────────────────────────────
const expectDesktop = (label, result) => {
  check(label, () => {
    assert.equal(result.run_desktop, true, 'must run the desktop lane');
    assert.equal(result.run_docs, true, 'must always run the docs lane');
    assert.equal(result.docs_only, false);
  });
};

check('docs-only PR -> docs lane only', () => {
  const r = classifyChanges({
    eventName: 'pull_request',
    files: ['docs/guide.md', 'docs/nested/deep.md', 'README.md', 'AGENTS.md', 'README.zh-CN.md'],
  });
  assert.deepEqual(r, { run_docs: true, run_desktop: false, docs_only: true, reason: 'docs-only' });
});

for (const file of [
  'AGENTS.md.bak',
  'LICENSE',
  'THIRD_PARTY_NOTICES',
  '.github/workflows/ci.yml',
  'apps/desktop/src/main/index.ts',
  'packages/shared/src/errors.ts',
  'channel-plugins/qq-channel/backend.js',
  'deploy/linux/install.sh',
  'scripts/helper.mjs',
  'package.json',
  'pnpm-lock.yaml',
  'unexpected',
  'README.md/..',
]) {
  expectDesktop(
    `non-doc path ${JSON.stringify(file)} runs the desktop lane`,
    classifyChanges({ eventName: 'pull_request', files: ['README.md', file] }),
  );
}

check('docs allowlist rejects files that only look like docs', () => {
  assert.equal(isDocsPath('docs/spec.md'), true);
  assert.equal(isDocsPath('README.ja.md'), true);
  assert.equal(isDocsPath('LICENSE'), false);
  assert.equal(isDocsPath('THIRD_PARTY_NOTICES'), false);
  assert.equal(isDocsPath('.github/workflows/ci.yml'), false);
  assert.equal(isDocsPath('apps/README.md'), false);
});

check('empty PR diff fails closed', () => {
  assert.deepEqual(classifyChanges({ eventName: 'pull_request', files: [] }), {
    run_docs: true,
    run_desktop: true,
    docs_only: false,
    reason: 'empty-or-diff-unavailable',
  });
});

check('unavailable diff fails closed', () => {
  const r = classifyChanges({ eventName: 'pull_request', files: ['docs/guide.md'], diffError: true });
  assert.equal(r.run_desktop, true);
  assert.equal(r.docs_only, false);
  assert.equal(r.reason, 'empty-or-diff-unavailable');
});

expectDesktop('push to main runs the desktop lane', classifyChanges({ eventName: 'push' }));
expectDesktop('workflow_dispatch runs the desktop lane', classifyChanges({ eventName: 'workflow_dispatch' }));
check('non-PR events report their reason', () => {
  assert.equal(classifyChanges({ eventName: 'push' }).reason, 'non-pr-event');
});

// Real three-dot diffs covering stacked-PR retarget safety.
{
  const repo = mkdtempSync(join(tmpdir(), 'fatiao-ci-classify-'));
  try {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    git(repo, '-c', 'init.defaultBranch=main', 'init', '-q');
    writeFileSync(join(repo, 'README.md'), '# base\n');
    const baseSha = commit(repo, 'base');

    // main -> parent(docs) -> child(docs)
    git(repo, 'checkout', '-q', '-b', 'feat/parent-docs');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'parent.md'), '# parent docs\n');
    const parentDocsSha = commit(repo, 'parent docs');
    git(repo, 'checkout', '-q', '-b', 'feat/child-docs-from-docs');
    writeFileSync(join(repo, 'docs', 'child.md'), '# child docs\n');
    const childDocsFromDocsSha = commit(repo, 'child docs from docs');

    // main -> parent(code) -> child(docs)
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'checkout', '-q', '-b', 'feat/parent-code');
    writeFileSync(join(repo, 'src.ts'), 'export const a = 1;\n');
    const parentCodeSha = commit(repo, 'parent code');
    git(repo, 'checkout', '-q', '-b', 'feat/child-docs-from-code');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'child-from-code.md'), '# child docs\n');
    const childDocsFromCodeSha = commit(repo, 'child docs from code');

    // main -> child(docs)
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'checkout', '-q', '-b', 'feat/child-docs-direct');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'direct.md'), '# direct docs\n');
    const childDocsFromMainSha = commit(repo, 'child docs from main');

    check('stacked PR main -> parent(docs) -> child(docs) stays docs-only', () => {
      const r = classifyRange({
        cwd: repo,
        base: parentDocsSha,
        head: childDocsFromDocsSha,
        baseRef: 'feat/parent-docs',
        defaultBranch: 'main',
      });
      assert.ok(r.files.includes('docs/child.md'), JSON.stringify(r.files));
      assert.ok(r.files.includes('docs/parent.md'), JSON.stringify(r.files));
      assert.equal(r.docs_only, true);
      assert.equal(r.run_desktop, false);
      assert.equal(r.run_docs, true);
    });

    check('stacked PR main -> parent(code) -> child(docs) fails safe and runs the desktop lane', () => {
      const r = classifyRange({
        cwd: repo,
        base: parentCodeSha,
        head: childDocsFromCodeSha,
        baseRef: 'feat/parent-code',
        defaultBranch: 'main',
      });
      assert.ok(r.files.includes('src.ts'), `expected src.ts in ${JSON.stringify(r.files)}`);
      assert.equal(r.run_desktop, true);
      assert.equal(r.docs_only, false);
    });

    check('direct PR main -> child(docs) stays docs-only', () => {
      const r = classifyRange({
        cwd: repo,
        base: baseSha,
        head: childDocsFromMainSha,
        baseRef: 'main',
        defaultBranch: 'main',
      });
      assert.deepEqual(r.files, ['docs/direct.md']);
      assert.equal(r.docs_only, true);
      assert.equal(r.run_desktop, false);
      assert.equal(r.run_docs, true);
    });

    check('git failure (unknown revision) fails closed', () => {
      const r = classifyRange({ cwd: repo, base: '0000000000000000000000000000000000000000', head: childDocsFromMainSha });
      assert.equal(r.diffError, true);
      assert.equal(r.run_desktop, true);
    });

    check('CLI --files-from --github-output writes the GitHub outputs', () => {
      const listPath = join(repo, 'files.txt');
      const outPath = join(repo, 'out.txt');
      writeFileSync(listPath, 'docs/note.md\nREADME.md\n', 'utf8');
      const r = spawnSync(
        process.execPath,
        [join(HERE, 'ci-classify.mjs'), '--event', 'pull_request', '--files-from', listPath, '--github-output', outPath],
        { cwd: repo, encoding: 'utf8' },
      );
      assert.equal(r.status, 0, `cli failed: ${(r.stderr || '').trim()}`);
      const written = readFileSync(outPath, 'utf8');
      for (const line of ['run_docs=true', 'run_desktop=false', 'docs_only=true', 'reason=docs-only']) {
        assert.ok(written.includes(line), `github output missing ${line}`);
      }
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// ── 3. Negative controls for the docs/hygiene gate ──────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-ci-docs-'));
  const noWorkflows = { cwd: dir, files: [], requiredWorkflows: [] };
  try {
    writeFileSync(join(dir, 'conflict.md'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\n');
    const conflict = checkDocsAndWorkflows({ ...noWorkflows, files: ['conflict.md'] });
    check('conflict marker in a doc fails the gate', () => {
      assert.equal(conflict.ok, false);
      assert.ok(
        conflict.failures.some((f) => /conflict marker/.test(f)),
        `expected a conflict-marker failure, got ${JSON.stringify(conflict.failures)}`,
      );
      assert.ok(conflict.checks > 0, 'the gate must have executed checks');
    });

    writeFileSync(
      join(dir, 'secret.md'),
      '-----BEGIN ' + 'PRIVATE KEY-----' + '\nMIIB\n-----END ' + 'PRIVATE KEY-----' + '\n',
    );
    const secret = checkDocsAndWorkflows({ ...noWorkflows, files: ['secret.md'] });
    check('private key header in a doc fails the scan', () => {
      assert.equal(secret.failures.some((f) => /private key/.test(f)), true, JSON.stringify(secret.failures));
    });

    writeFileSync(join(dir, 'token.md'), 'token: ' + 'ghp_' + '0'.repeat(24) + '\n');
    const token = checkDocsAndWorkflows({ ...noWorkflows, files: ['token.md'] });
    check('live-looking GitHub token in a doc fails the scan', () => {
      assert.equal(token.failures.some((f) => /GitHub token/.test(f)), true, JSON.stringify(token.failures));
    });

    writeFileSync(join(dir, 'clean.md'), '# Clean\n\nNo markers, no secrets.\n');
    const clean = checkDocsAndWorkflows({ ...noWorkflows, files: ['clean.md'] });
    check('clean markdown passes the gate', () => {
      assert.equal(clean.ok, true, JSON.stringify(clean.failures));
      assert.ok(clean.checks > 0);
      assert.deepEqual(clean.docFiles, ['clean.md']);
    });

    const empty = checkDocsAndWorkflows({ ...noWorkflows, files: ['missing.md'] });
    check('an empty documentation target list fails closed', () => {
      assert.equal(empty.ok, false);
      assert.ok(empty.failures.some((f) => /no existing documentation file/.test(f)), JSON.stringify(empty.failures));
    });

    check('ci-docs-check CLI passes on this repository and prints its counts', () => {
      const r = spawnSync(process.execPath, [join(HERE, 'ci-docs-check.mjs')], { cwd: REPO, encoding: 'utf8' });
      assert.equal(r.status, 0, `ci-docs-check failed: ${(r.stderr || '').trim()}`);
      assert.match(r.stdout, /PASS ci-docs-check: checked \d+ doc file\(s\), \d+ workflow file\(s\)/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 4. run-selfchecks discovery + anti-empty guard ──────────────────────────
check('run-selfchecks.mjs collects channel-plugins and deploy selfchecks', () => {
  const src = readText('apps/desktop/scripts/run-selfchecks.mjs');
  assert.ok(src.includes("join(repoRoot, 'channel-plugins')"), 'must walk channel-plugins');
  assert.ok(src.includes("join(repoRoot, 'deploy')"), 'must walk deploy');
  assert.ok(src.includes('walk(join(repoRoot, \'channel-plugins\'), files)'), 'the channel-plugins walk must be invoked');
  assert.ok(src.includes('walk(join(repoRoot, \'deploy\'), files)'), 'the deploy walk must be invoked');
});

check('run-selfchecks.mjs discovers *.selfcheck.ts via walkTs and runs them with tsx', () => {
  const src = readText('apps/desktop/scripts/run-selfchecks.mjs');
  assert.ok(src.includes('function walkTs('), 'must define walkTs');
  assert.ok(src.includes(".endsWith('.selfcheck.ts')"), 'walkTs must collect *.selfcheck.ts');
  const walkInvoke = src.indexOf('walkTs(srcRoot, files)');
  const sortIdx = src.indexOf('files.sort()');
  assert.ok(walkInvoke >= 0, 'must invoke walkTs(srcRoot, files)');
  assert.ok(sortIdx >= 0, 'must still sort discovered files');
  assert.ok(walkInvoke < sortIdx, 'walkTs must run before files.sort()');
  assert.ok(src.includes("f.endsWith('.selfcheck.ts')"), 'run loop must special-case .selfcheck.ts retry');
});

check('run-selfchecks.mjs cannot fake-green an empty run', () => {
  const src = readText('apps/desktop/scripts/run-selfchecks.mjs');
  assert.ok(src.includes('passed === 0'), 'must guard on passed === 0');
  assert.ok(/files\.length === 0/.test(src), 'must guard on files.length === 0');
  const guard = src.slice(src.indexOf('files.length === 0 ||'));
  assert.ok(/process\.exit\(1\)/.test(guard), 'the guard must exit non-zero');
});

console.log(`\nciGateWorkflow.selfcheck: ${checks} assertion group(s) passed`);
