#!/usr/bin/env node
// ci-classify.mjs — deterministic change classifier for `.github/workflows/ci.yml`.
//
// WHY
//   The PR workflow has to answer one question cheaply and *before* anything is
//   installed: "does this pull request touch only documentation?" A docs-only PR
//   still gets real verification (docs hygiene, privacy scan, workflow integrity)
//   but skips the 20-minute desktop install/build/selfcheck lane. Two failure
//   modes matter more than the speed win:
//
//     1. A narrow allowlist. `LICENSE`/`THIRD_PARTY_NOTICES` look like docs but
//        `openSourceNotices.selfcheck.mjs` validates them, so treating them as
//        docs-only would let a licence edit skip the suite that guards it.
//        Everything not explicitly a doc — `.github/**`, `apps/**`, `packages/**`,
//        `channel-plugins/**`, `deploy/**`, `scripts/**`, package manifests, an
//        unknown path — runs the full desktop lane.
//     2. Fail closed. An empty file list (a merge-only PR) or a diff that cannot
//        be computed must never be read as "nothing to verify": both escalate to
//        the full desktop lane.
//
//   `run_docs` is therefore ALWAYS true — the aggregated required check must
//   never see zero executed verification jobs.
//
// THREE-DOT DIFF
//   `git diff --name-only <base>...<head>` (three dots) diffs against the merge
//   base, not the tip of the base branch. A stacked PR that targets a feature
//   branch therefore classifies on what *it* changed, not on everything its
//   parent branch already contains.
//
// RUNTIME: plain `node`, zero third-party imports — it runs in CI before
// `pnpm install`.
//
// CLI:
//   node apps/desktop/scripts/ci-classify.mjs --event pull_request \
//     --base <sha> --head <sha> --base-ref <ref> --default-branch main \
//     --github-output "$GITHUB_OUTPUT"
//
// STACKED PR SAFETY
//   A stacked PR targeting a non-default base branch is classified against both
//   its own merge base (`<base>...<head>`) and the default branch
//   (`<defaultRef>...<head>`), taking the union. If the child PR is later
//   retargeted to the default branch without a push, the `CI Gate` verdict on
//   its HEAD SHA was already computed with the parent's code changes in view.
//   node apps/desktop/scripts/ci-classify.mjs --event push --github-output "$GITHUB_OUTPUT"
//   node apps/desktop/scripts/ci-classify.mjs --event pull_request --files-from files.txt
//
// Prints a human-readable summary; with `--github-output` it also appends
// `run_docs=`, `run_desktop=`, `docs_only=` and `reason=` lines.

import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Strict documentation allowlist. A path is documentation only if it matches one
 * of these; anything else is code-or-CI and forces the desktop lane.
 */
export const DOCS_ALLOWLIST = [
  /^docs\//, // any file under docs/
  /^[^/]+\.md$/, // root-level markdown (AGENTS.md, README.md, README.zh-CN.md, …)
];

/** @param {string} file repo-relative path (forward slashes) */
export function isDocsPath(file) {
  const p = String(file).replaceAll('\\', '/');
  return DOCS_ALLOWLIST.some((re) => re.test(p));
}

/**
 * @typedef {{ run_docs: boolean, run_desktop: boolean, docs_only: boolean, reason: string }} Classification
 */

/**
 * Classify a set of changed files.
 *
 * @param {{ eventName?: string, files?: string[], diffError?: boolean }} input
 * @returns {Classification}
 */
export function classifyChanges({ eventName, files, diffError } = {}) {
  // Non-PR events (push to main, workflow_dispatch) always run everything.
  if (eventName !== 'pull_request') {
    return { run_docs: true, run_desktop: true, docs_only: false, reason: 'non-pr-event' };
  }

  const changed = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f.trim()) : [];
  if (diffError || changed.length === 0) {
    return { run_docs: true, run_desktop: true, docs_only: false, reason: 'empty-or-diff-unavailable' };
  }

  if (changed.every(isDocsPath)) {
    return { run_docs: true, run_desktop: false, docs_only: true, reason: 'docs-only' };
  }
  return { run_docs: true, run_desktop: true, docs_only: false, reason: 'code-or-ci-changes' };
}

/** Split `git diff --name-only` output into repo-relative paths. */
export function parseNameOnly(stdout) {
  const out = [];
  for (const rawLine of String(stdout || '').split('\n')) {
    let line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    // Defensive: tolerate `--name-status`-shaped or tab-separated output.
    if (line.includes('\t')) line = line.split('\t').pop();
    // Renames/copies can surface as `old => new`; the new path is what matters.
    if (line.includes(' => ')) line = line.split(' => ').pop();
    line = line.trim();
    if (!line) continue;
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

/**
 * Resolve the changed paths for a commit range with a three-dot diff.
 * Never throws: a git failure is reported as `diffError: true` so the caller
 * fails closed.
 *
 * @param {{ base?: string|null, head?: string|null, cwd?: string }} input
 * @returns {{ files: string[], diffError: boolean, error?: string }}
 */
export function gitDiffNames({ base, head, cwd = process.cwd() } = {}) {
  if (!base || !head) return { files: [], diffError: true, error: 'missing base/head sha' };
  const r = spawnSync('git', ['diff', '--name-only', `${base}...${head}`], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.error) return { files: [], diffError: true, error: r.error.message };
  if (r.status !== 0) {
    const err = `${(r.stderr || '').trim() || `git diff exited ${r.status}`}`.trim();
    return { files: [], diffError: true, error: err };
  }
  return { files: parseNameOnly(r.stdout), diffError: false };
}

function gitRefResolves(ref, cwd) {
  if (!ref) return false;
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return r.status === 0;
}

function resolveDefaultBranchRef(defaultBranch, cwd) {
  const branch = String(defaultBranch || 'main').trim() || 'main';
  const remote = `origin/${branch}`;
  if (gitRefResolves(remote, cwd)) return remote;
  if (gitRefResolves(branch, cwd)) return branch;
  return null;
}

/**
 * Resolve the PR changed-file list. For a stacked PR (baseRef present and not
 * the default branch), union the own-range diff with the default-branch diff so
 * the verdict stays valid if the PR is later retargeted to the default branch.
 *
 * @param {{ base?: string|null, head?: string|null, cwd?: string, baseRef?: string|null, defaultBranch?: string }} input
 * @returns {{ files: string[], diffError: boolean, error?: string }}
 */
function diffForPullRequest({ base, head, cwd = process.cwd(), baseRef = null, defaultBranch = 'main' } = {}) {
  const primary = gitDiffNames({ base, head, cwd });
  const ref = String(baseRef || '').trim();
  const defBranch = String(defaultBranch || 'main').trim() || 'main';
  if (!ref || ref === defBranch) return primary;
  if (primary.diffError) return primary;

  const defaultRef = resolveDefaultBranchRef(defBranch, cwd);
  if (!defaultRef) {
    return { files: [], diffError: true, error: `cannot resolve default branch ${defBranch}` };
  }
  const defaultDiff = gitDiffNames({ base: defaultRef, head, cwd });
  if (defaultDiff.diffError) {
    return { files: [], diffError: true, error: defaultDiff.error || `diff against ${defaultRef} failed` };
  }
  const files = [...primary.files];
  for (const f of defaultDiff.files) {
    if (!files.includes(f)) files.push(f);
  }
  return { files, diffError: false };
}

/**
 * Convenience wrapper: resolve a commit range, then classify it as a PR.
 * Used by `ciGateWorkflow.selfcheck.mjs` against a real throwaway repository.
 *
 * @param {{ base?: string|null, head?: string|null, cwd?: string, eventName?: string, baseRef?: string|null, defaultBranch?: string }} input
 * @returns {Classification & { files: string[], diffError: boolean }}
 */
export function classifyRange({
  base,
  head,
  cwd,
  eventName = 'pull_request',
  baseRef = null,
  defaultBranch = 'main',
} = {}) {
  const diff =
    eventName === 'pull_request'
      ? diffForPullRequest({ base, head, cwd, baseRef, defaultBranch })
      : gitDiffNames({ base, head, cwd });
  const result = classifyChanges({ eventName, files: diff.files, diffError: diff.diffError });
  return { ...result, files: diff.files, diffError: diff.diffError };
}

function readFileList(path) {
  const abs = resolve(path);
  return parseNameOnly(readFileSync(abs, 'utf8'));
}

function parseArgs(argv) {
  const opts = {
    event: 'pull_request',
    base: null,
    head: null,
    baseRef: null,
    defaultBranch: 'main',
    filesFrom: null,
    githubOutput: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--event':
        opts.event = next();
        break;
      case '--base':
        opts.base = next();
        break;
      case '--head':
        opts.head = next();
        break;
      case '--base-ref':
        opts.baseRef = next();
        break;
      case '--default-branch':
        opts.defaultBranch = next();
        break;
      case '--files-from':
        opts.filesFrom = next();
        break;
      case '--github-output':
        opts.githubOutput = next();
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      'usage: node apps/desktop/scripts/ci-classify.mjs --event <pull_request|push|workflow_dispatch>\n' +
        '       [--base <sha> --head <sha>] [--base-ref <ref>] [--default-branch <branch>]\n' +
        '       [--files-from <path>] [--github-output <path>]',
    );
    return 0;
  }

  let files = [];
  let diffError = false;
  if (opts.filesFrom) {
    files = readFileList(opts.filesFrom);
  } else if (opts.event === 'pull_request') {
    const diff = diffForPullRequest({
      base: opts.base,
      head: opts.head,
      cwd: process.cwd(),
      baseRef: opts.baseRef,
      defaultBranch: opts.defaultBranch,
    });
    files = diff.files;
    diffError = diff.diffError;
    if (diffError) console.log(`ci-classify: diff unavailable (${diff.error || 'unknown'}) — failing closed`);
  }

  const result = classifyChanges({ eventName: opts.event, files, diffError });

  console.log(`ci-classify: event=${opts.event} changed=${files.length} reason=${result.reason}`);
  if (files.length && files.length <= 20) for (const f of files) console.log(`  ${f}`);
  if (files.length > 20) for (const f of files.slice(0, 20)) console.log(`  ${f}`);
  if (files.length > 20) console.log(`  … and ${files.length - 20} more`);
  console.log(
    `ci-classify: run_docs=${result.run_docs} run_desktop=${result.run_desktop} docs_only=${result.docs_only}`,
  );

  if (opts.githubOutput) {
    const lines = [
      `run_docs=${result.run_docs}`,
      `run_desktop=${result.run_desktop}`,
      `docs_only=${result.docs_only}`,
      `reason=${result.reason}`,
    ].join('\n');
    appendFileSync(opts.githubOutput, lines + '\n', 'utf8');
  }
  return 0;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`ci-classify: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
