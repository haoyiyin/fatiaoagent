#!/usr/bin/env node
// ci-docs-check.mjs — docs, hygiene and workflow-integrity gate for `.github/workflows/ci.yml`.
//
// WHY
//   Docs-only pull requests skip the desktop lane, so the docs lane must be real
//   verification rather than a rubber stamp. This gate runs with **plain node**
//   (no `pnpm install`, no dependencies), so it is fast enough to run on every
//   PR while still catching the failures that documentation and workflow edits
//   actually cause:
//
//     1. Whitespace errors and conflict markers on changed lines
//        (`git diff --check <base>...<head>`) — a `<<<<<<< HEAD` that survives a
//        bad merge breaks the build later and hides in a docs diff.
//  2. Broken/non-UTF-8/unreadable documentation, leaked key material
//        (`-----BEGIN … PRIVATE KEY-----`) and live-looking GitHub tokens
//        (`ghp_…` / `gho_…`) pasted into a doc.
//     3. Workflow integrity: the workflows that ship the product must still be
//        parseable text (no leading tabs inside YAML), must still exist, and the
//        PR workflow must keep the mandates it was introduced with — `name: CI`,
//        `pull_request:`, `fetch-depth: 0`, `ELECTRON_SKIP_BINARY_DOWNLOAD` and
//        the aggregated required check `name: CI Gate`. Deleting one of those is
//        how a merge gate silently stops gating.
//
//   Every check is counted; running zero checks is a failure, never a PASS.
//
// RUNTIME: plain `node`, zero third-party imports.
//
// CLI:
//   node apps/desktop/scripts/ci-docs-check.mjs
//   node apps/desktop/scripts/ci-docs-check.mjs --base <sha> --head <sha>
//   node apps/desktop/scripts/ci-docs-check.mjs --files-from <path>

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Workflows that must keep existing; the first one also carries the PR gate. */
export const REQUIRED_WORKFLOWS = [
  '.github/workflows/ci.yml',
  '.github/workflows/linux-webui.yml',
  '.github/workflows/release.yml',
];

/** Mandates the PR workflow must keep (substring checks; see header). */
export const CI_WORKFLOW_MANDATES = [
  'name: CI',
  'pull_request:',
  'fetch-depth: 0',
  'ELECTRON_SKIP_BINARY_DOWNLOAD',
  'name: CI Gate',
];

const CONFLICT_MARKER_RE = /^(<<<<<<< |=======$|>>>>>>> )/m;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const SECRET_TOKEN_RES = [/ghp_[A-Za-z0-9]{20,}/, /gho_[A-Za-z0-9]{20,}/];

/** Files we never treat as documentation even if a caller lists them. */
const DOC_EXTENSIONS = ['.md', '.mdx', '.markdown', '.txt'];

function isDocLike(file) {
  const lower = file.toLowerCase();
  if (lower.startsWith('docs/')) return true;
  return DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function normalize(file) {
  return String(file).replaceAll('\\', '/').replace(/^\.\//, '').trim();
}

/** Parse `git diff --name-only` output into unique repo-relative paths. */
function parseNameOnly(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split('\n')) {
    let line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    if (line.includes('\t')) line = line.split('\t').pop();
    if (line.includes(' => ')) line = line.split(' => ').pop();
    line = normalize(line);
    if (line && !out.includes(line)) out.push(line);
  }
  return out;
}

function safeRead(abs) {
  try {
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Run the docs/hygiene/workflow gate.
 *
 * @param {{
 *   cwd?: string,
 *   base?: string | null,
 *   head?: string | null,
 *   files?: string[] | null,
 *   requiredWorkflows?: string[],
 *   mandates?: string[],
 * }} [options]
 * @returns {{ ok: boolean, checks: number, docFiles: string[], workflowFiles: string[], failures: string[] }}
 */
export function checkDocsAndWorkflows(options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : REPO_ROOT;
  const base = options.base || null;
  const head = options.head || null;
  const explicitFiles = Array.isArray(options.files) ? options.files : null;
  const requiredWorkflows = options.requiredWorkflows || REQUIRED_WORKFLOWS;
  const mandates = options.mandates || CI_WORKFLOW_MANDATES;

  const failures = [];
  let checks = 0;
  const fail = (msg) => failures.push(msg);
  const tick = () => {
    checks++;
  };

  // ── 1. Whitespace / conflict markers on changed lines ──────────────────────
  let diffFiles = null;
  if (base && head && !explicitFiles) {
    tick();
    const r = spawnSync('git', ['diff', '--check', `${base}...${head}`], { cwd, encoding: 'utf8' });
    if (r.error) {
      fail(`git diff --check ${base}...${head} failed to run: ${r.error.message}`);
    } else if (r.status !== 0) {
      const detail = ((r.stdout || '') + (r.stderr || '')).trim() || `exit ${r.status}`;
      fail(`git diff --check ${base}...${head} reported problems:\n${detail}`);
    }

    // Changed paths, so a PR only inspects the docs it actually touched.
    tick();
    const names = spawnSync('git', ['diff', '--name-only', `${base}...${head}`], { cwd, encoding: 'utf8' });
    if (names.error || names.status !== 0) {
      const detail = names.error ? names.error.message : ((names.stderr || '').trim() || `exit ${names.status}`);
      fail(`git diff --name-only ${base}...${head} failed: ${detail}`);
      diffFiles = [];
    } else {
      diffFiles = parseNameOnly(names.stdout);
    }
  }

  // ── Resolve which documentation files to inspect ───────────────────────────
  let candidates;
  if (explicitFiles) {
    candidates = explicitFiles.map(normalize).filter(Boolean);
  } else if (base && head) {
    candidates = (diffFiles || []).filter(isDocLike);
  } else {
    // No range: fall back to the repository's own documentation surface.
    candidates = discoverDocs(cwd);
  }

  // AGENTS.md / README.md are always part of the documentation contract, so they
  // are always inspected (they also guarantee a non-empty target list).
  for (const anchor of ['AGENTS.md', 'README.md']) {
    if (!candidates.includes(anchor)) candidates.push(anchor);
  }
  const docFiles = [...new Set(candidates)].filter(Boolean);

  // ── 2. Documentation content checks ────────────────────────────────────────
  let existingDocs = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const rel of docFiles) {
    const abs = join(cwd, rel);
    if (!existsSync(abs)) continue;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    existingDocs++;

    tick();
    if (st.size === 0) {
      fail(`${rel}: file is empty`);
      continue;
    }

    let bytes;
    try {
      bytes = readFileSync(abs);
    } catch (err) {
      fail(`${rel}: unreadable (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    tick();
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      fail(`${rel}: not valid UTF-8 (decode error)`);
      continue;
    }
    if (!text.trim()) {
      fail(`${rel}: file is whitespace-only`);
      continue;
    }

    tick();
    const conflict = CONFLICT_MARKER_RE.exec(text);
    if (conflict) fail(`${rel}: contains a git conflict marker (${JSON.stringify(conflict[0])})`);

    tick();
    const key = PRIVATE_KEY_RE.exec(text);
    if (key) fail(`${rel}: contains a raw private key header (${JSON.stringify(key[0])})`);

    tick();
    for (const re of SECRET_TOKEN_RES) {
      const token = re.exec(text);
      if (token) fail(`${rel}: contains what looks like a live GitHub token (${token[0].slice(0, 4)}…)`);
    }
  }

  tick();
  if (existingDocs < 1) {
    fail('no existing documentation file was checked — refusing to pass an empty docs run');
  }

  // ── 3. Workflow integrity ──────────────────────────────────────────────────
  let workflowFiles = 0;
  for (const rel of requiredWorkflows) {
    const abs = join(cwd, rel);
    tick();
    if (!existsSync(abs)) {
      fail(`${rel}: required workflow is missing`);
      continue;
    }
    const text = safeRead(abs);
    tick();
    if (text === null) {
      fail(`${rel}: unreadable`);
      continue;
    }
    if (!text.trim()) {
      fail(`${rel}: workflow file is empty`);
      continue;
    }
    workflowFiles++;

    tick();
    const tabs = text.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /^\t/.test(l));
    if (tabs.length) {
      const first = tabs[0];
      fail(`${rel}: contains a literal leading tab at line ${first[0]} (YAML requires spaces)`);
    }
  }

  const ciAbs = join(cwd, requiredWorkflows[0] || '.github/workflows/ci.yml');
  if (requiredWorkflows.length > 0 && existsSync(ciAbs)) {
    const ciText = safeRead(ciAbs) || '';
    for (const mandate of mandates) {
      tick();
      if (!ciText.includes(mandate)) fail(`${requiredWorkflows[0]}: missing required declaration ${JSON.stringify(mandate)}`);
    }
  }

  tick();
  if (checks === 0) fail('no checks were executed — failing closed');

  return {
    ok: failures.length === 0,
    checks,
    docFiles: docFiles.filter((f) => existsSync(join(cwd, f))),
    workflowFiles,
    failures,
  };
}

/** Root `*.md` plus `docs/**\/*.md`, used when no diff range is available. */
function listDir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function scanDocs(dir, relPrefix, out, depth) {
  if (depth > 8) return;
  for (const name of listDir(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const abs = join(dir, name);
    const rel = `${relPrefix}/${name}`;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) scanDocs(abs, rel, out, depth + 1);
    else if (st.isFile() && name.endsWith('.md')) out.push(rel);
  }
}

function discoverDocs(root) {
  const out = [];
  for (const name of listDir(root)) {
    if (name.endsWith('.md') && isFile(join(root, name))) out.push(name);
  }
  const docsDir = join(root, 'docs');
  if (existsSync(docsDir)) scanDocs(docsDir, 'docs', out, 0);
  return out.sort();
}

function parseArgs(argv) {
  const opts = { base: null, head: null, filesFrom: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--base':
        opts.base = next();
        break;
      case '--head':
        opts.head = next();
        break;
      case '--files-from':
        opts.filesFrom = next();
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
      'usage: node apps/desktop/scripts/ci-docs-check.mjs [--base <sha> --head <sha>] [--files-from <path>]',
    );
    return 0;
  }

  const files = opts.filesFrom
    ? parseNameOnly(readFileSync(resolve(opts.filesFrom), 'utf8'))
    : null;

  const result = checkDocsAndWorkflows({
    cwd: REPO_ROOT,
    base: opts.base,
    head: opts.head,
    files,
  });

  for (const f of result.failures) console.error(`FAIL ci-docs-check: ${f}`);
  if (!result.ok) {
    console.error(`FAIL ci-docs-check: ${result.failures.length} problem(s) across ${result.checks} check(s)`);
    return 1;
  }
  console.log(
    `PASS ci-docs-check: checked ${result.docFiles.length} doc file(s), ${result.workflowFiles} workflow file(s)`,
  );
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
    console.error(`FAIL ci-docs-check: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
