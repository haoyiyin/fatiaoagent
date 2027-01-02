/**
 * Pure-Node selfcheck for deploy/bug-report-worker.
 *
 * Why: the public anonymous bug-report Worker authenticates to GitHub only via a
 * least-privilege GitHub App (never a PAT), scans reports for sensitive content
 * without echoing it, uses native rate-limit bindings + zero-DB dedupe, and
 * verifies exact Issue receipts in the fixed repository. This gate exercises all
 * of those contracts against loopback mock servers and ephemeral RSA-2048 keys,
 * including negative mutation controls for each security-critical branch.
 *
 * Run: node deploy/bug-report-worker/worker.selfcheck.mjs
 */
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

import {
  FIXED_OWNER,
  FIXED_REPO_NAME,
  FIXED_REPO,
  DEFAULT_GITHUB_API_BASE_URL,
  validateGitHubApiBaseUrl,
  parseGitHubAppConfig,
  pemToPkcs8Der,
  signGitHubAppJwt,
} from './src/githubApp.mjs';
import { scanSensitiveContent } from './src/sensitiveCheck.mjs';
import {
  SUBMIT_PATH,
  HEALTH_PATH,
  BUG_REPORT_LIMITS,
  validateBugReportPayload,
  formatGitHubIssueBody,
  extractClientIp,
  createBugReportWorkerHandler,
} from './src/index.mjs';

const APP_ID = '123456';
const INSTALLATION_ID = '999001';
const MOCK_INSTALLATION_TOKEN = 'ghs_mock_installation_token_value_123456';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SOURCE_DIR = path.join(__dirname, 'src');

let assertionCount = 0;
let failureCount = 0;
const cleanups = [];
let submissionCounter = 0;

function check(condition, label) {
  assertionCount += 1;
  if (condition) {
    console.log(`PASS: ${label}`);
  } else {
    failureCount += 1;
    console.error(`FAIL: ${label}`);
  }
}

function nextSubmissionId() {
  submissionCounter += 1;
  return `submission_${String(submissionCounter).padStart(16, '0')}`;
}

function validPayload(overrides = {}) {
  return {
    title: 'App crashes on startup',
    steps: '1. Open the app\n2. Open settings\n3. Observe the crash',
    expected: 'Settings window opens normally',
    actual: 'Application exits immediately after opening settings',
    confirmPublic: true,
    clientSubmissionId: nextSubmissionId(),
    locale: 'en-US',
    website: '',
    ...overrides,
  };
}

function uniquePayload(overrides = {}) {
  const tag = `ref${String(submissionCounter + 1).padStart(8, '0')}`;
  const submissionId = overrides.clientSubmissionId ?? nextSubmissionId();
  return validPayload({
    title: `App crash report ${tag}`,
    steps: `1. Open the app (${tag})\n2. Open settings\n3. Observe the crash`,
    expected: `Settings window opens normally (${tag})`,
    actual: `Application exits immediately (${tag})`,
    clientSubmissionId: submissionId,
    ...overrides,
  });
}

function contentOverridesFrom(report) {
  return {
    title: report.title,
    steps: report.steps,
    expected: report.expected,
    actual: report.actual,
  };
}

function makeRequest(body, options = {}) {
  const method = options.method ?? 'POST';
  const path = options.path ?? SUBMIT_PATH;
  const headers = new Headers(options.headers || {});
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (!headers.has('content-type')) {
      headers.set('Content-Type', 'application/json');
    }
  }
  return new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: payload,
  });
}

async function callWorker(handler, env, requestOrOptions, maybeOptions = {}) {
  const request =
    requestOrOptions instanceof Request
      ? requestOrOptions
      : makeRequest(requestOrOptions?.body, requestOrOptions);
  const response = await handler(request, env, maybeOptions.ctx);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

function responseLeaksSecret(res, secret) {
  if (!secret) return false;
  if (res.text.includes(secret)) return true;
  for (const value of res.headers.values()) {
    if (String(value).includes(secret)) return true;
  }
  return false;
}

async function startMockGitHub() {
  const state = {
    tokenRequests: [],
    issueRequests: [],
    issueCounter: 0,
    issueResponder: null,
    issueDelayMs: 0,
    tokenResponder: null,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      jsonBody = null;
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      jsonBody,
    };

    if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(req.url)) {
      state.tokenRequests.push(record);
      let result;
      if (state.tokenResponder) {
        result = await state.tokenResponder(record, state);
      } else {
        result = {
          status: 201,
          body: {
            token: MOCK_INSTALLATION_TOKEN,
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
        };
      }
      const status = result.status ?? 201;
      const payload =
        result.rawBody !== undefined ? result.rawBody : JSON.stringify(result.body ?? {});
      res.writeHead(status, { 'Content-Type': 'application/json', ...(result.headers || {}) });
      res.end(payload);
      return;
    }

    if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(req.url)) {
      state.issueRequests.push(record);
      const delayMs =
        typeof state.issueDelayMs === 'function'
          ? state.issueDelayMs(record)
          : state.issueDelayMs;
      if (delayMs > 0) await delay(delayMs);
      let result;
      if (state.issueResponder) {
        result = await state.issueResponder(record, state);
      } else {
        state.issueCounter += 1;
        result = {
          status: 201,
          body: {
            number: state.issueCounter,
            html_url: `https://github.com/${FIXED_REPO}/issues/${state.issueCounter}`,
          },
        };
      }
      if (result === 'DROP') {
        req.socket.destroy();
        return;
      }
      const status = result.status ?? 201;
      const payload =
        result.rawBody !== undefined ? result.rawBody : JSON.stringify(result.body ?? {});
      res.writeHead(status, { 'Content-Type': 'application/json', ...(result.headers || {}) });
      res.end(payload);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = server.address().port;
  const close = async () => {
    if (!server.listening) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  };
  cleanups.push(close);
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close,
  };
}

function makeEnv(mockUrl, overrides = {}) {
  return {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
    GITHUB_APP_PRIVATE_KEY: globalThis.__TEST_PKCS1_PEM__,
    GITHUB_API_BASE_URL: mockUrl,
    IP_RATE_LIMIT_PERIOD_SEC: '60',
    GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
    ISOLATE_IP_MAX_REQUESTS: '1000',
    ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    ...overrides,
  };
}

function verifyJwt(jwt, publicKeyPem, expectedIss) {
  const parts = String(jwt).split('.');
  if (parts.length !== 3) return { ok: false };
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false };
  }
  const signatureValid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKeyPem,
    Buffer.from(parts[2], 'base64url')
  );
  return {
    ok:
      signatureValid &&
      header.alg === 'RS256' &&
      header.typ === 'JWT' &&
      payload.iss === expectedIss &&
      Number.isInteger(payload.iat) &&
      Number.isInteger(payload.exp) &&
      payload.exp - payload.iat === 600 &&
      payload.exp > payload.iat,
    header,
    payload,
  };
}

function assertSecurityHeaders(res, label) {
  check(
    res.headers.get('content-type') === 'application/json; charset=utf-8',
    `${label}: Content-Type is application/json; charset=utf-8`
  );
  check(res.headers.get('cache-control') === 'no-store', `${label}: Cache-Control is no-store`);
  check(
    res.headers.get('x-content-type-options') === 'nosniff',
    `${label}: X-Content-Type-Options is nosniff`
  );
}

function stripJsonc(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false;
        out += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function withSourceMutations(mutations) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fatiao-bug-worker-mut-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['githubApp.mjs', 'sensitiveCheck.mjs', 'index.mjs']) {
    copyFileSync(path.join(SOURCE_DIR, file), path.join(dir, file));
  }
  for (const mutation of mutations) {
    const target = path.join(dir, mutation.file);
    const original = readFileSync(target, 'utf8');
    if (!original.includes(mutation.from)) {
      throw new Error(`Mutation pattern not found in ${mutation.file}: ${mutation.label}`);
    }
    writeFileSync(target, original.replace(mutation.from, mutation.to));
  }
  return {
    dir,
    indexUrl: pathToFileURL(path.join(dir, 'index.mjs')).href,
    githubAppUrl: pathToFileURL(path.join(dir, 'githubApp.mjs')).href,
  };
}

async function main() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  globalThis.__TEST_PKCS1_PEM__ = pkcs1Pem;

  // -------------------------------------------------------------------------
  // 0. Entrypoint contract + direct multipart upload module audit
  // -------------------------------------------------------------------------
  const wranglerRaw = readFileSync(path.join(__dirname, 'wrangler.jsonc'), 'utf8');
  let wranglerConfig = null;
  try {
    wranglerConfig = JSON.parse(stripJsonc(wranglerRaw));
  } catch {
    wranglerConfig = null;
  }
  check(
    Boolean(wranglerConfig) && wranglerConfig.main === 'src/entry.mjs',
    'wrangler.jsonc main points to src/entry.mjs'
  );
  check(
    Boolean(wranglerConfig) &&
      existsSync(path.join(__dirname, wranglerConfig.main)),
    'wrangler.jsonc main entrypoint exists on disk'
  );

  const entryNamespace = await import(
    pathToFileURL(path.join(SOURCE_DIR, 'entry.mjs')).href
  );
  const entryKeys = Object.keys(entryNamespace);
  check(
    entryKeys.length === 1 && entryKeys[0] === 'default',
    'src/entry.mjs has strictly one default export and zero named exports'
  );
  check(
    typeof entryNamespace.default === 'object' &&
      entryNamespace.default !== null &&
      typeof entryNamespace.default.fetch === 'function',
    'src/entry.mjs default export is an ExportedHandler with fetch()'
  );
  const entryHealthResponse = await entryNamespace.default.fetch(
    new Request('http://127.0.0.1/healthz'),
    {},
    {}
  );
  const entryHealthText = await entryHealthResponse.text();
  let entryHealthBody = null;
  try {
    entryHealthBody = JSON.parse(entryHealthText);
  } catch {
    entryHealthBody = null;
  }
  check(
    entryHealthResponse.status === 200 &&
      entryHealthBody?.ok === true &&
      entryHealthBody?.configured === false &&
      entryHealthBody?.authMode === 'github_app' &&
      entryHealthBody?.repo === 'haoyiyin/fatiaoagent',
    'src/entry.mjs default fetch() answers GET /healthz with expected unconfigured health body'
  );

  const indexNamespace = await import(
    pathToFileURL(path.join(SOURCE_DIR, 'index.mjs')).href
  );
  const indexKeys = Object.keys(indexNamespace);
  check(
    indexKeys.length > 1 &&
      Object.prototype.hasOwnProperty.call(indexNamespace, 'FIXED_REPO') &&
      !entryKeys.includes('FIXED_REPO'),
    'negative control: src/index.mjs still exports non-Entrypoint constants (e.g. FIXED_REPO), so only src/entry.mjs satisfies workerd default-only entrypoint validation'
  );
  check(
    JSON.stringify(indexKeys.sort()) !== JSON.stringify(['default']),
    'negative control: Object.keys(index.mjs) is not ["default"] and would fail the entrypoint export check'
  );

  const multipartModules = ['entry.mjs', 'index.mjs', 'githubApp.mjs', 'sensitiveCheck.mjs'];
  const discoveredSpecifiers = [];
  for (const file of multipartModules) {
    const filePath = path.join(SOURCE_DIR, file);
    check(
      existsSync(filePath),
      `direct multipart module src/${file} exists on disk`
    );
    if (!existsSync(filePath)) continue;
    const source = stripJsComments(readFileSync(filePath, 'utf8'));
    const specifierRe =
      /(?:^|\n)\s*(?:import|export)\s+(?:[^;'"]*\s+from\s+)?['"]([^'"]+)['"]/g;
    let match;
    while ((match = specifierRe.exec(source)) !== null) {
      discoveredSpecifiers.push({ file, specifier: match[1] });
    }
  }
  check(
    discoveredSpecifiers.length >= 3,
    'direct multipart modules declare real relative static imports/exports'
  );
  for (const { file, specifier } of discoveredSpecifiers) {
    const normalized = specifier.replace(/\\/g, '/');
    const resolved = path.resolve(SOURCE_DIR, specifier);
    const relativeResolved = path.relative(SOURCE_DIR, resolved);
    check(
      normalized.startsWith('./') &&
        normalized.endsWith('.mjs') &&
        !normalized.startsWith('node:') &&
        !normalized.includes('..') &&
        !path.isAbsolute(specifier),
      `direct multipart import/export ${file} -> '${specifier}' is a strictly relative ./ *.mjs specifier (no node:, bare npm, or parent traversal)`
    );
    check(
      !relativeResolved.startsWith('..') &&
        !path.isAbsolute(relativeResolved) &&
        existsSync(resolved) &&
        path.dirname(resolved) === SOURCE_DIR,
      `direct multipart import/export ${file} -> '${specifier}' resolves inside deploy/bug-report-worker/src`
    );
  }

  // -------------------------------------------------------------------------
  // 1. PEM parsing + RS256 JWT for both PKCS#8 and PKCS#1
  // -------------------------------------------------------------------------
  for (const [label, pem] of [
    ['PKCS#8', pkcs8Pem],
    ['PKCS#1', pkcs1Pem],
  ]) {
    const der = pemToPkcs8Der(pem);
    check(der instanceof Uint8Array && der.length > 100 && der[0] === 0x30, `${label}: pemToPkcs8Der returns DER SEQUENCE`);
    let importedDerOk = false;
    try {
      const keyObject = crypto.createPrivateKey({
        key: Buffer.from(der),
        format: 'der',
        type: 'pkcs8',
      });
      importedDerOk = keyObject.asymmetricKeyType === 'rsa';
    } catch {
      importedDerOk = false;
    }
    check(importedDerOk, `${label}: wrapped DER parses as RSA PKCS#8 private key`);
    const nowSec = 1_700_000_000;
    const jwt = await signGitHubAppJwt({ appId: APP_ID, privateKeyPem: pem, nowSec });
    const verified = verifyJwt(jwt, publicKeyPem, APP_ID);
    check(verified.ok, `${label}: signGitHubAppJwt produces a valid RS256 JWT`);
    check(
      verified.payload && verified.payload.iat === nowSec - 60 && verified.payload.exp === nowSec + 540,
      `${label}: JWT iat is now-60 and exp is now+540 (9 minute lifetime)`
    );
  }
  check(
    FIXED_OWNER === 'haoyiyin' &&
      FIXED_REPO_NAME === 'fatiaoagent' &&
      FIXED_REPO === 'haoyiyin/fatiaoagent' &&
      DEFAULT_GITHUB_API_BASE_URL === 'https://api.github.com',
    'fixed repository constants are haoyiyin/fatiaoagent'
  );

  // URL validation boundaries
  check(validateGitHubApiBaseUrl('https://api.github.com/') === 'https://api.github.com', 'validateGitHubApiBaseUrl accepts https and strips trailing slash');
  check(validateGitHubApiBaseUrl('https://api.github.com') === 'https://api.github.com', 'validateGitHubApiBaseUrl accepts bare https://api.github.com');
  check(validateGitHubApiBaseUrl('http://127.0.0.1:8080/') === 'http://127.0.0.1:8080', 'validateGitHubApiBaseUrl accepts loopback http');
  check(validateGitHubApiBaseUrl('http://localhost:8080') === 'http://localhost:8080', 'validateGitHubApiBaseUrl accepts localhost loopback http');
  check(validateGitHubApiBaseUrl('http://[::1]:8080/') === 'http://[::1]:8080', 'validateGitHubApiBaseUrl accepts IPv6 loopback http');
  for (const badHttps of [
    'https://other.example.com',
    'https://api.github.com.evil.example',
    'https://api.github.com/custom',
    'https://api.github.com/custom/',
    'https://api.github.com?x=1',
    'http://example.com',
  ]) {
    let rejected = false;
    try { validateGitHubApiBaseUrl(badHttps); } catch { rejected = true; }
    check(rejected, `validateGitHubApiBaseUrl rejects ${badHttps}`);
  }
  let badHttpRejected = false;
  try { validateGitHubApiBaseUrl('http://example.com'); } catch { badHttpRejected = true; }
  check(badHttpRejected, 'validateGitHubApiBaseUrl rejects non-loopback http');
  let credsRejected = false;
  try { validateGitHubApiBaseUrl('https://user:pass@api.github.com'); } catch { credsRejected = true; }
  check(credsRejected, 'validateGitHubApiBaseUrl rejects credentials');
  let queryRejected = false;
  try { validateGitHubApiBaseUrl('https://api.github.com?x=1'); } catch { queryRejected = true; }
  check(queryRejected, 'validateGitHubApiBaseUrl rejects query');
  let hashRejected = false;
  try { validateGitHubApiBaseUrl('https://api.github.com#x'); } catch { hashRejected = true; }
  check(hashRejected, 'validateGitHubApiBaseUrl rejects fragment');

  // -------------------------------------------------------------------------
  // 2. parseGitHubAppConfig: App-only, never PAT
  // -------------------------------------------------------------------------
  const validConfigEnv = {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
    GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
  };
  const parsedValid = parseGitHubAppConfig(validConfigEnv);
  check(
    parsedValid.configured === true &&
      parsedValid.appId === APP_ID &&
      parsedValid.installationId === INSTALLATION_ID &&
      typeof parsedValid.privateKeyPem === 'string' &&
      parsedValid.privateKeyPem.includes('BEGIN RSA PRIVATE KEY'),
    'parseGitHubAppConfig accepts valid GitHub App config'
  );
  const parsedEscaped = parseGitHubAppConfig({
    ...validConfigEnv,
    GITHUB_APP_PRIVATE_KEY: pkcs1Pem.replace(/\n/g, '\\n'),
  });
  check(parsedEscaped.configured === true, 'parseGitHubAppConfig normalizes literal \\n escapes in PEM secret');
  for (const missing of ['GITHUB_APP_ID', 'GITHUB_APP_INSTALLATION_ID', 'GITHUB_APP_PRIVATE_KEY']) {
    const env = { ...validConfigEnv };
    delete env[missing];
    check(parseGitHubAppConfig(env).configured === false, `parseGitHubAppConfig rejects missing ${missing}`);
  }
  check(
    parseGitHubAppConfig({ GITHUB_ISSUES_TOKEN: `ghp_${'a'.repeat(36)}` }).configured === false,
    'parseGitHubAppConfig rejects PAT-only GITHUB_ISSUES_TOKEN environment'
  );
  check(
    parseGitHubAppConfig({ ...validConfigEnv, GITHUB_APP_PRIVATE_KEY: `ghp_${'a'.repeat(36)}` }).configured === false,
    'parseGitHubAppConfig rejects ghp_ token supplied as private key'
  );
  check(
    parseGitHubAppConfig({ ...validConfigEnv, GITHUB_APP_PRIVATE_KEY: `github_pat_${'a'.repeat(24)}` }).configured === false,
    'parseGitHubAppConfig rejects github_pat_ token supplied as private key'
  );
  check(
    parseGitHubAppConfig({ ...validConfigEnv, GITHUB_APP_PRIVATE_KEY: `gho_${'a'.repeat(36)}` }).configured === false,
    'parseGitHubAppConfig rejects gho_ token supplied as private key'
  );
  check(
    parseGitHubAppConfig({ ...validConfigEnv, GITHUB_APP_ID: 'not-numeric' }).configured === false,
    'parseGitHubAppConfig rejects non-numeric app id'
  );

  // -------------------------------------------------------------------------
  // 3. Sensitive content scan: catches secrets, never echoes them, no false positives
  // -------------------------------------------------------------------------
  const cleanBase = {
    title: 'Normal technical bug report',
    steps: '1. Click the button\n2. Check the dialog',
    expected: 'Version 1.2.3 opens the dialog',
    actual: 'Version 1.2.3 shows a blank panel',
  };
  const sensitiveCases = [
    ['private_key', 'Private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----'],
    ['private_key', 'Private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----'],
    ['credential', 'GitHub classic token', `ghp_${'A1b2C3d4E5'.repeat(4)}`],
    ['credential', 'GitHub fine-grained token', `github_pat_${'AbCdEf123456_'.repeat(2)}`],
    ['credential', 'OpenAI-style sk token', `sk-${'aB3dE5fG7hI9jK1lM3nO5pQ7'}`],
    ['credential', 'Anthropic sk-ant token', `sk-ant-api03-${'aB3dE5fG7hI9jK1lM3nO5pQ7'}`],
    ['credential', 'Fatiao key', `fatiaoai_${'aB3dE5fG7hI9'}`],
    ['credential', 'Google API key', `AIza${'A1b2C3d4E5'.repeat(3)}ABCDE`],
    ['credential', 'AWS access key id', `AKIA${'ABCDEFGHIJKLMNOP'}`],
    ['credential', 'Slack token', 'xoxb-1234567890abcdef'],
    ['credential', 'Telegram bot token', `123456789:${'A'.repeat(35)}`],
    ['credential', 'Bearer token', `Bearer ${'AbCdEfGhIjKlMnOpQrSt'}`],
    ['credential', 'JWT', `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`],
    ['credential', 'password assignment', 'password=supersecret123'],
    ['credential', 'API key assignment', 'api_key: "ABCDEFGH12345678"'],
    ['credential', 'Authorization header', 'Authorization: Bearer abcdefghijklmnop'],
    ['credential', 'Cookie header', 'Cookie: sessionid=abcdef123456'],
    ['email', 'email address', 'alice@company.com'],
    ['credential', 'credential in HTTPS URL', 'https://user:supersecret123@example.com/path'],
    ['credential', 'credential in Postgres URL', 'postgresql://admin:supersecret@db.example.com/app'],
    ['credential', 'credential in Redis URL', 'redis://user:secretpass@cache.example.com:6379'],
    ['credential', 'credential in MongoDB URL', 'mongodb+srv://user:secretpass@cluster.example.com/db'],
    ['local_path', 'macOS home path', '/Users/alice/project'],
    ['local_path', 'macOS bare home path at end', '/Users/alice'],
    ['local_path', 'macOS quoted home path', '("/Users/alice")'],
    ['local_path', 'macOS home path before punctuation', '/Users/alice,'],
    ['local_path', 'Linux home path', '/home/bob/notes'],
    ['local_path', 'Linux home path followed by whitespace', '/home/bob notes'],
    ['local_path', 'Linux home path followed by closing bracket', '[see /home/bob]'],
    ['local_path', 'Windows home path', 'C:\\Users\\alice\\Desktop'],
    ['local_path', 'Windows bare home path at end', 'C:\\Users\\alice'],
    ['local_path', 'Windows quoted home path', '"C:\\Users\\alice"'],
  ];
  for (const [category, label, secret] of sensitiveCases) {
    const scan = scanSensitiveContent({ ...cleanBase, actual: `Encountered:\n${secret}` });
    const serialized = JSON.stringify(scan);
    check(
      scan.ok === false && scan.categories.includes(category),
      `scanSensitiveContent detects ${label} as ${category}`
    );
    check(!serialized.includes(secret), `scanSensitiveContent never echoes ${label}`);
  }
  for (const [field, expectedCategory, secret] of [
    ['title', 'email', 'title alice@company.com'],
    ['steps', 'local_path', '/home/bob/notes'],
    ['expected', 'credential', `ghp_${'A1b2C3d4E5'.repeat(4)}`],
    ['actual', 'private_key', '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----'],
  ]) {
    const scan = scanSensitiveContent({ ...cleanBase, [field]: secret });
    check(
      scan.ok === false && scan.categories.includes(expectedCategory),
      `scanSensitiveContent scans every field (${field})`
    );
  }
  const multiScan = scanSensitiveContent({
    title: 'Mail alice@company.com',
    steps: 'Saved under /Users/alice/project',
    expected: `Token sk-${'aB3dE5fG7hI9jK1lM3nO5pQ7'}`,
    actual: '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----',
  });
  check(
    multiScan.ok === false &&
      JSON.stringify(multiScan.categories) ===
        JSON.stringify(['credential', 'email', 'local_path', 'private_key']),
    'scanSensitiveContent returns sorted deduplicated category slugs only'
  );
  const cleanReports = [
    {
      title: 'Settings panel closes after saving',
      steps: '1. Click button\n2. Open https://github.com/haoyiyin/fatiaoagent/issues/12\n3. Check ~/.hermes/',
      expected: 'The panel stays open (v2.4.1)',
      actual: 'The panel closes after 0.5 seconds',
    },
    {
      title: '界面文字显示异常',
      steps: '1. 打开设置\n2. 切换语言\n3. 重启应用',
      expected: '正常显示中文',
      actual: '出现空白面板',
    },
    {
      title: '設定画面の不具合',
      steps: '1. 設定を開く\n2. 保存する',
      expected: '設定が保存される',
      actual: '画面が閉じる',
    },
    {
      title: 'مشكلة في الواجهة',
      steps: '1. افتح الإعدادات\n2. احفظ التغييرات',
      expected: 'يتم حفظ الإعدادات',
      actual: 'تظهر شاشة فارغة',
    },
    {
      title: 'Ошибка в настройках',
      steps: '1. Откройте настройки\n2. Нажмите сохранить',
      expected: 'Настройки сохраняются',
      actual: 'Окно закрывается',
    },
    {
      title: 'Placeholder paths allowed',
      steps: '1. Check /Users/example/project\n2. Check /home/user/notes\n3. Check /Users/username/app\n4. Check C:\\Users\\user\\Desktop',
      expected: 'Generic placeholder paths stay allowed',
      actual: 'They do not trigger local_path',
    },
  ];
  for (let i = 0; i < cleanReports.length; i += 1) {
    const scan = scanSensitiveContent(cleanReports[i]);
    check(scan.ok === true && scan.categories.length === 0, `scanSensitiveContent allows clean report #${i + 1}`);
  }
  const normalUrlScan = scanSensitiveContent({
    ...cleanBase,
    steps: '1. Open https://github.com/haoyiyin/fatiaoagent/issues/12 and https://example.com:8080/path\n2. Observe the page',
  });
  check(
    normalUrlScan.ok === true && normalUrlScan.categories.length === 0,
    'credential-in-URL pattern does not false-positive on normal URLs (including explicit ports)'
  );
  const placeholderPathScan = scanSensitiveContent({
    ...cleanBase,
    steps: '1. Check /Users/example, /home/user, /Users/username and ~/.hermes/\n2. Observe the page',
  });
  check(
    placeholderPathScan.ok === true && placeholderPathScan.categories.length === 0,
    'local_path terminator tightening still allows placeholder users and ~/ paths at punctuation boundaries'
  );

  // -------------------------------------------------------------------------
  // 4. Handler + mock GitHub App API tests
  // -------------------------------------------------------------------------
  const mock = await startMockGitHub();
  const env = makeEnv(mock.url);

  // extractClientIp behavior
  const cfReq = new Request('https://worker.test/healthz', {
    headers: { 'CF-Connecting-IP': '203.0.113.5' },
  });
  check(extractClientIp(cfReq, {}) === '203.0.113.5', 'extractClientIp trusts valid CF-Connecting-IP IPv4');
  const cfV6Req = new Request('https://worker.test/healthz', {
    headers: { 'CF-Connecting-IP': '2001:DB8::1' },
  });
  check(extractClientIp(cfV6Req, {}) === '2001:db8::1', 'extractClientIp validates and normalizes IPv6 CF-Connecting-IP');
  const cfBadReq = new Request('https://worker.test/healthz', {
    headers: { 'CF-Connecting-IP': 'not-an-ip' },
  });
  check(extractClientIp(cfBadReq, {}) === 'local-dev', 'extractClientIp rejects malformed CF-Connecting-IP');
  const xffReq = new Request('https://worker.test/healthz', {
    headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.9' },
  });
  check(extractClientIp(xffReq, {}) === 'local-dev', 'extractClientIp ignores X-Forwarded-For by default');
  check(
    extractClientIp(xffReq, { ALLOW_DEV_IP_HEADER: '1' }) === '203.0.113.9',
    'extractClientIp uses rightmost valid X-Forwarded-For only when dev header flag is set'
  );

  // Health + unconfigured/PAT-only fail closed
  const healthReq = makeRequest(undefined, { method: 'GET', path: HEALTH_PATH });
  const configuredLimiter = { limit: async () => ({ success: true }) };
  const healthWithBindings = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    makeEnv(mock.url, {
      BUG_REPORT_IP_LIMITER: configuredLimiter,
      BUG_REPORT_GLOBAL_LIMITER: configuredLimiter,
    }),
    healthReq
  );
  check(
    healthWithBindings.status === 200 &&
      healthWithBindings.body?.ok === true &&
      healthWithBindings.body?.configured === true &&
      healthWithBindings.body?.authMode === 'github_app' &&
      healthWithBindings.body?.repo === 'haoyiyin/fatiaoagent' &&
      healthWithBindings.body?.rateLimitBinding?.ip === true &&
      healthWithBindings.body?.rateLimitBinding?.global === true,
    'GET /healthz reports configured GitHub App auth and native rate-limit bindings'
  );
  assertSecurityHeaders(healthWithBindings, 'health response');

  const healthUnconfigured = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    {},
    makeRequest(undefined, { method: 'GET', path: HEALTH_PATH })
  );
  check(
    healthUnconfigured.status === 200 &&
      healthUnconfigured.body?.configured === false &&
      healthUnconfigured.body?.rateLimitBinding?.ip === false &&
      healthUnconfigured.body?.rateLimitBinding?.global === false,
    'GET /healthz reports configured:false without GitHub App secrets'
  );

  const unconfiguredHandler = createBugReportWorkerHandler({ cache: null });
  const tokenCountBeforeUnconfigured = mock.state.tokenRequests.length;
  const issueCountBeforeUnconfigured = mock.state.issueRequests.length;
  const unconfiguredPost = await callWorker(
    unconfiguredHandler,
    { GITHUB_API_BASE_URL: mock.url },
    makeRequest(uniquePayload())
  );
  check(
    unconfiguredPost.status === 503 && unconfiguredPost.body?.code === 'E_BUG_REPORT_UNAVAILABLE',
    'unconfigured POST returns 503 E_BUG_REPORT_UNAVAILABLE'
  );
  const patOnlyEnv = {
    GITHUB_API_BASE_URL: mock.url,
    GITHUB_ISSUES_TOKEN: `ghp_${'a'.repeat(36)}`,
  };
  const patOnlyHealth = await callWorker(
    unconfiguredHandler,
    patOnlyEnv,
    makeRequest(undefined, { method: 'GET', path: HEALTH_PATH })
  );
  const patOnlyPost = await callWorker(
    unconfiguredHandler,
    patOnlyEnv,
    makeRequest(uniquePayload())
  );
  check(
    patOnlyHealth.body?.configured === false &&
      patOnlyPost.status === 503 &&
      patOnlyPost.body?.code === 'E_BUG_REPORT_UNAVAILABLE',
    'PAT-only env never counts as configured and returns 503'
  );
  const invalidBaseEnv = makeEnv(mock.url, {
    GITHUB_API_BASE_URL: 'https://other.example.com',
  });
  const invalidBaseHealth = await callWorker(
    unconfiguredHandler,
    invalidBaseEnv,
    makeRequest(undefined, { method: 'GET', path: HEALTH_PATH })
  );
  const invalidBasePost = await callWorker(
    unconfiguredHandler,
    invalidBaseEnv,
    makeRequest(uniquePayload())
  );
  const invalidPathHealth = await callWorker(
    unconfiguredHandler,
    makeEnv(mock.url, { GITHUB_API_BASE_URL: 'https://api.github.com/custom' }),
    makeRequest(undefined, { method: 'GET', path: HEALTH_PATH })
  );
  check(
    invalidBaseHealth.body?.configured === false &&
      invalidPathHealth.body?.configured === false,
    'GET /healthz reports configured:false when GITHUB_API_BASE_URL is disallowed or has a custom path'
  );
  check(
    invalidBasePost.status === 503 &&
      invalidBasePost.body?.code === 'E_BUG_REPORT_UNAVAILABLE',
    'POST with disallowed HTTPS GITHUB_API_BASE_URL fails closed as 503 E_BUG_REPORT_UNAVAILABLE'
  );
  check(
    mock.state.tokenRequests.length === tokenCountBeforeUnconfigured &&
      mock.state.issueRequests.length === issueCountBeforeUnconfigured,
    'unconfigured/PAT-only/invalid-base-url requests make zero GitHub calls'
  );

  // Method / path / content-type / validation quick checks
  check(
    (await callWorker(createBugReportWorkerHandler({ cache: null }), env, makeRequest(undefined, { method: 'POST', path: HEALTH_PATH }))).status === 405,
    'POST /healthz returns 405'
  );
  check(
    (await callWorker(createBugReportWorkerHandler({ cache: null }), env, makeRequest(undefined, { method: 'GET', path: '/unknown' }))).status === 404,
    'unknown path returns 404'
  );
  check(
    (await callWorker(createBugReportWorkerHandler({ cache: null }), env, makeRequest(undefined, { method: 'GET', path: SUBMIT_PATH }))).status === 405,
    'GET submit path returns 405'
  );
  const wrongType = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    env,
    makeRequest('raw', { headers: { 'Content-Type': 'text/plain' } })
  );
  check(wrongType.status === 415 && wrongType.body?.code === 'E_BUG_REPORT_INVALID_INPUT', 'non-JSON Content-Type returns 415');
  const tooLarge = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    env,
    makeRequest(JSON.stringify({ ...validPayload(), padding: 'x'.repeat(20000) }))
  );
  check(tooLarge.status === 413 && tooLarge.body?.code === 'E_BUG_REPORT_INVALID_INPUT', 'body over 16384 bytes returns 413');
  const missingConfirm = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    env,
    makeRequest(validPayload({ confirmPublic: false }))
  );
  check(
    missingConfirm.status === 400 && missingConfirm.body?.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    'confirmPublic:false returns 400 E_BUG_REPORT_CONFIRM_REQUIRED'
  );
  const extraField = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    env,
    makeRequest({ ...validPayload(), sessionId: 'leak' })
  );
  check(extraField.status === 400 && extraField.body?.code === 'E_BUG_REPORT_INVALID_INPUT', 'extra field returns 400');
  const honeypot = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    env,
    makeRequest(validPayload({ website: 'https://spam.example' }))
  );
  check(honeypot.status === 400 && honeypot.body?.code === 'E_BUG_REPORT_INVALID_INPUT', 'non-empty honeypot returns 400');

  // Happy path
  const handler = createBugReportWorkerHandler({ cache: null });
  const happyReport = uniquePayload();
  const clientSecretCookie = 'CLIENT_COOKIE_SECRET_DO_NOT_FORWARD';
  const clientAuthSecret = 'Bearer CLIENT_AUTH_SECRET_DO_NOT_FORWARD';
  const happyReq = makeRequest(happyReport, {
    headers: {
      Cookie: `session=${clientSecretCookie}`,
      Authorization: clientAuthSecret,
      'X-Forwarded-For': '198.51.100.55',
    },
  });
  const happy = await callWorker(handler, env, happyReq);
  check(
    happy.status === 201 &&
      happy.body?.ok === true &&
      happy.body?.issueNumber === 1 &&
      happy.body?.issueUrl === 'https://github.com/haoyiyin/fatiaoagent/issues/1' &&
      happy.body?.deduplicated === false,
    'happy path returns 201 with exact fixed-repo receipt'
  );
  assertSecurityHeaders(happy, 'happy response');
  check(mock.state.tokenRequests.length === 1, 'happy path exchanges JWT at installation access_tokens endpoint once');
  check(mock.state.issueRequests.length === 1, 'happy path creates exactly one GitHub issue');

  const tokenReq = mock.state.tokenRequests[0];
  check(
    tokenReq.url === `/app/installations/${INSTALLATION_ID}/access_tokens` &&
      tokenReq.method === 'POST',
    'token request targets configured installation access_tokens endpoint'
  );
  const tokenAuth = tokenReq.headers.authorization || '';
  const jwt = tokenAuth.startsWith('Bearer ') ? tokenAuth.slice('Bearer '.length) : '';
  const jwtVerified = verifyJwt(jwt, publicKeyPem, APP_ID);
  check(jwtVerified.ok, 'token request Authorization carries valid RS256 GitHub App JWT');
  check(
    tokenReq.headers.accept === 'application/vnd.github+json' &&
      tokenReq.headers['x-github-api-version'] === '2022-11-28' &&
      tokenReq.headers['content-type'] === 'application/json' &&
      tokenReq.headers['user-agent'] === 'fatiaoagent-feedback-worker/1.0',
    'token request uses required GitHub API headers and user agent'
  );
  check(
    JSON.stringify(tokenReq.jsonBody) ===
      JSON.stringify({ repositories: ['fatiaoagent'], permissions: { issues: 'write' } }),
    'token request body is scoped strictly to fatiaoagent issues:write'
  );

  const issueReq = mock.state.issueRequests[0];
  check(
    issueReq.url === '/repos/haoyiyin/fatiaoagent/issues' &&
      issueReq.headers.authorization === `Bearer ${MOCK_INSTALLATION_TOKEN}`,
    'issue request targets fixed repo and uses installation token'
  );
  check(
    issueReq.headers.accept === 'application/vnd.github+json' &&
      issueReq.headers['x-github-api-version'] === '2022-11-28' &&
      issueReq.headers['content-type'] === 'application/json' &&
      issueReq.headers['user-agent'] === 'fatiaoagent-feedback-worker/1.0',
    'issue request uses required GitHub API headers and user agent'
  );
  check(
    issueReq.headers.cookie === undefined &&
      issueReq.headers['x-forwarded-for'] === undefined &&
      issueReq.headers['cf-connecting-ip'] === undefined &&
      !JSON.stringify(issueReq.headers).includes(clientSecretCookie) &&
      issueReq.headers.authorization !== clientAuthSecret,
    'no client auth/cookie/IP headers are forwarded to GitHub'
  );
  check(
    issueReq.jsonBody?.title === happyReport.title &&
      issueReq.jsonBody?.body ===
        formatGitHubIssueBody({
          steps: happyReport.steps,
          expected: happyReport.expected,
          actual: happyReport.actual,
        }) &&
      JSON.stringify(issueReq.jsonBody?.labels) === JSON.stringify(['bug']),
    'issue request body carries title, formatted markdown, and bug label'
  );
  check(
    !issueReq.rawBody.includes(happyReport.clientSubmissionId) &&
      !issueReq.rawBody.includes('confirmPublic'),
    'issue body omits clientSubmissionId and confirmPublic metadata'
  );

  // Sensitive check returns 422, zero GitHub calls, and stores no dedupe state
  const tokenCountBeforeSensitive = mock.state.tokenRequests.length;
  const issueCountBeforeSensitive = mock.state.issueRequests.length;
  const sensitiveId = nextSubmissionId();
  const sensitiveReport = uniquePayload({
    clientSubmissionId: sensitiveId,
    steps: '1. Open settings\n2. Paste alice@company.com and sk-proj-abcdefghijklmnopqrstuvwx\n3. Save',
  });
  const sensitive = await callWorker(handler, env, makeRequest(sensitiveReport));
  check(
    sensitive.status === 422 &&
      sensitive.body?.ok === false &&
      sensitive.body?.code === 'E_BUG_REPORT_SENSITIVE_CONTENT' &&
      Array.isArray(sensitive.body?.categories) &&
      sensitive.body.categories.includes('email') &&
      sensitive.body.categories.includes('credential'),
    'sensitive content returns 422 E_BUG_REPORT_SENSITIVE_CONTENT with category slugs'
  );
  check(
    !sensitive.text.includes('alice@company.com') &&
      !sensitive.text.includes('sk-proj-abcdefghijklmnopqrstuvwx'),
    'sensitive response never echoes matched secret values'
  );
  check(
    mock.state.tokenRequests.length === tokenCountBeforeSensitive &&
      mock.state.issueRequests.length === issueCountBeforeSensitive,
    'sensitive content triggers zero GitHub calls'
  );
  const afterSensitiveClean = await callWorker(
    handler,
    env,
    makeRequest(
      uniquePayload({
        clientSubmissionId: sensitiveId,
        title: 'Retry after scrubbing secrets',
        steps: '1. Open settings\n2. Remove the contact details\n3. Save',
        expected: 'The report submits cleanly',
        actual: 'The report is accepted after scrubbing',
      })
    )
  );
  check(
    afterSensitiveClean.status === 201 && afterSensitiveClean.body?.issueNumber === 2,
    'scrubbing sensitive content and resubmitting same ID succeeds (no poisoned dedupe entry)'
  );

  // Sequential idempotent replay + token caching on second distinct report
  const tokenCountBeforeSecond = mock.state.tokenRequests.length;
  const issueCountBeforeReplay = mock.state.issueRequests.length;
  const replay = await callWorker(handler, env, makeRequest(happyReport));
  check(
    replay.status === 200 &&
      replay.body?.ok === true &&
      replay.body?.issueNumber === 1 &&
      replay.body?.issueUrl === 'https://github.com/haoyiyin/fatiaoagent/issues/1' &&
      replay.body?.deduplicated === true,
    'sequential same-ID replay returns 200 deduplicated:true with cached receipt'
  );
  check(
    mock.state.tokenRequests.length === tokenCountBeforeSecond &&
      mock.state.issueRequests.length === issueCountBeforeReplay,
    'sequential replay makes zero GitHub calls'
  );
  const secondReport = uniquePayload();
  const second = await callWorker(handler, env, makeRequest(secondReport));
  check(
    second.status === 201 && second.body?.issueNumber === 3,
    'second distinct report creates issue #3'
  );
  check(
    mock.state.tokenRequests.length === tokenCountBeforeSecond &&
      mock.state.issueRequests.length === issueCountBeforeReplay + 1,
    'installation token is cached across distinct reports (1 token call, 2nd issue call)'
  );

  // Concurrent same clientSubmissionId
  mock.state.issueDelayMs = 120;
  const concurrentSameIdReport = uniquePayload();
  const issueCountBeforeConcurrentSame = mock.state.issueRequests.length;
  const [sameA, sameB] = await Promise.all([
    callWorker(handler, env, makeRequest(concurrentSameIdReport)),
    callWorker(handler, env, makeRequest(concurrentSameIdReport)),
  ]);
  mock.state.issueDelayMs = 0;
  const sameStatuses = [sameA.status, sameB.status].sort((a, b) => a - b);
  check(
    JSON.stringify(sameStatuses) === JSON.stringify([200, 201]) &&
      sameA.body?.issueNumber === sameB.body?.issueNumber &&
      sameA.body?.issueUrl === sameB.body?.issueUrl &&
      sameA.body?.issueUrl === `https://github.com/haoyiyin/fatiaoagent/issues/${sameA.body?.issueNumber}` &&
      (sameA.body?.deduplicated === true || sameB.body?.deduplicated === true),
    'concurrent same-ID submissions collapse to one issue (one 201, one 200 deduplicated:true)'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeConcurrentSame + 1,
    'concurrent same-ID submissions make exactly one GitHub issue call'
  );

  // Concurrent identical content different IDs
  mock.state.issueDelayMs = 120;
  const baseConcurrentContent = uniquePayload();
  const contentAReport = { ...baseConcurrentContent, clientSubmissionId: nextSubmissionId() };
  const contentBReport = {
    ...baseConcurrentContent,
    ...contentOverridesFrom(baseConcurrentContent),
    clientSubmissionId: nextSubmissionId(),
  };
  const issueCountBeforeConcurrentContent = mock.state.issueRequests.length;
  const [contentA, contentB] = await Promise.all([
    callWorker(handler, env, makeRequest(contentAReport)),
    callWorker(handler, env, makeRequest(contentBReport)),
  ]);
  mock.state.issueDelayMs = 0;
  const contentWinner = contentA.status === 201 ? contentA : contentB;
  const contentLoser = contentA.status === 201 ? contentB : contentA;
  check(
    contentWinner.status === 201 &&
      contentLoser.status === 409 &&
      contentLoser.body?.code === 'E_BUG_REPORT_DUPLICATE',
    'concurrent identical content with different IDs returns one 201 and one 409 duplicate'
  );
  check(
    !contentLoser.text.includes('https://github.com/') &&
      !contentLoser.text.includes(`issues/${contentWinner.body?.issueNumber}`),
    'duplicate 409 response never leaks prior issue number or URL'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeConcurrentContent + 1,
    'concurrent identical content makes exactly one GitHub issue call'
  );

  // Native rate-limit binding failure (per-IP, then global)
  const limiterKeys = [];
  const deniedIpLimiter = {
    limit: async ({ key }) => {
      limiterKeys.push(key);
      return { success: false };
    },
  };
  const tokenCountBeforeLimit = mock.state.tokenRequests.length;
  const issueCountBeforeLimit = mock.state.issueRequests.length;
  const ipLimited = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    makeEnv(mock.url, { BUG_REPORT_IP_LIMITER: deniedIpLimiter }),
    makeRequest(uniquePayload(), { headers: { 'CF-Connecting-IP': '203.0.113.50' } })
  );
  check(
    ipLimited.status === 429 &&
      ipLimited.body?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      ipLimited.body?.retryAfterSec === 60 &&
      ipLimited.headers.get('retry-after') === '60',
    'native IP rate-limit binding denial returns 429 E_BUG_REPORT_RATE_LIMITED with Retry-After'
  );
  check(limiterKeys.includes('ip:203.0.113.50'), 'native IP rate limiter is keyed by ip:<clientIp>');

  const globalKeys = [];
  const deniedGlobalLimiter = {
    limit: async ({ key }) => {
      globalKeys.push(key);
      return { success: false };
    },
  };
  const globalLimited = await callWorker(
    createBugReportWorkerHandler({ cache: null }),
    makeEnv(mock.url, {
      BUG_REPORT_IP_LIMITER: { limit: async () => ({ success: true }) },
      BUG_REPORT_GLOBAL_LIMITER: deniedGlobalLimiter,
    }),
    makeRequest(uniquePayload())
  );
  check(
    globalLimited.status === 429 &&
      globalLimited.body?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      globalLimited.body?.retryAfterSec === 60 &&
      globalLimited.headers.get('retry-after') === '60',
    'native global rate-limit binding denial returns 429 E_BUG_REPORT_RATE_LIMITED with Retry-After'
  );
  check(globalKeys.includes('global:bug-reports'), 'native global rate limiter uses global:bug-reports key');
  check(
    mock.state.tokenRequests.length === tokenCountBeforeLimit &&
      mock.state.issueRequests.length === issueCountBeforeLimit,
    'rate-limited requests make zero GitHub calls'
  );

  // Isolate sliding-window fallback
  const isolateLimitedHandler = createBugReportWorkerHandler({ cache: null });
  const isolateEnv = makeEnv(mock.url, {
    ISOLATE_IP_MAX_REQUESTS: '2',
    ISOLATE_IP_WINDOW_MS: '60000',
  });
  const isolateResponses = [];
  for (let i = 0; i < 3; i += 1) {
    isolateResponses.push(
      await callWorker(
        isolateLimitedHandler,
        isolateEnv,
        makeRequest(
          uniquePayload({
            steps: '1. Open settings\n2. Paste alice@company.com\n3. Save',
          }),
          { headers: { 'CF-Connecting-IP': '203.0.113.60' } }
        )
      )
    );
  }
  check(
    isolateResponses[0].status === 422 &&
      isolateResponses[1].status === 422 &&
      isolateResponses[2].status === 429 &&
      isolateResponses[2].body?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      Number(isolateResponses[2].headers.get('retry-after')) >= 1,
    'isolate per-IP sliding-window fallback returns 429 after configured max requests'
  );

  // Upstream 500 -> 502 (no secret leak) -> clean retry with same ID
  const retryId = nextSubmissionId();
  const retryReport = uniquePayload({ clientSubmissionId: retryId });
  mock.state.issueResponder = () => ({ status: 500, body: { message: 'INTERNAL_FAILURE_DETAIL' } });
  const issueCountBeforeFail = mock.state.issueRequests.length;
  const failed = await callWorker(handler, env, makeRequest(retryReport));
  check(
    failed.status === 502 &&
      failed.body?.ok === false &&
      failed.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'upstream GitHub 500 returns 502 E_BUG_REPORT_UPSTREAM_ERROR'
  );
  const latestTokenJwt = (mock.state.tokenRequests[0]?.headers.authorization || '').replace(/^Bearer /, '');
  check(
    !responseLeaksSecret(failed, pkcs1Pem.slice(30, 90)) &&
      !responseLeaksSecret(failed, MOCK_INSTALLATION_TOKEN) &&
      !responseLeaksSecret(failed, latestTokenJwt) &&
      !responseLeaksSecret(failed, 'INTERNAL_FAILURE_DETAIL') &&
      !responseLeaksSecret(failed, 'BEGIN RSA PRIVATE KEY'),
    'upstream failure response never leaks key, JWT, installation token, or upstream body'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeFail + 1,
    'failed upstream attempt tried issue creation once'
  );
  mock.state.issueResponder = null;
  const recovered = await callWorker(handler, env, makeRequest(retryReport));
  check(
    recovered.status === 201 &&
      recovered.body?.ok === true &&
      Number.isInteger(recovered.body?.issueNumber) &&
      recovered.body.issueUrl ===
        `https://github.com/haoyiyin/fatiaoagent/issues/${recovered.body.issueNumber}`,
    'retry with same clientSubmissionId after 502 succeeds (failure was not cached)'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeFail + 2,
    'recovered retry made a fresh GitHub issue call'
  );

  // Forged receipt URL and mismatched issue number
  const forgedReport = uniquePayload();
  mock.state.issueResponder = () => ({
    status: 201,
    body: { number: 77, html_url: 'https://github.com/haoyiyin/fatiaoagent/issues/78' },
  });
  const forged = await callWorker(handler, env, makeRequest(forgedReport));
  check(
    forged.status === 502 && forged.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'mismatched issue number in html_url receipt returns 502'
  );
  mock.state.issueResponder = () => ({
    status: 201,
    body: { number: 88, html_url: 'https://github.com/haoyiyin/fatiaoagent/issues/88?evil=1' },
  });
  const forgedQuery = await callWorker(handler, env, makeRequest(uniquePayload()));
  check(
    forgedQuery.status === 502 && forgedQuery.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'receipt URL with query suffix is rejected as 502'
  );
  mock.state.issueResponder = () => ({
    status: 201,
    body: { number: 89, html_url: 'https://github.com/haoyiyin/other-repo/issues/89' },
  });
  const forgedRepo = await callWorker(handler, env, makeRequest(uniquePayload()));
  check(
    forgedRepo.status === 502 && forgedRepo.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'receipt URL for another repository is rejected as 502'
  );

  // GitHub rate-limit zero response maps to 503 E_BUG_REPORT_UNAVAILABLE
  mock.state.issueResponder = () => ({
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'retry-after': '30' },
    body: { message: 'rate limit' },
  });
  const upstreamBusy = await callWorker(handler, env, makeRequest(uniquePayload()));
  check(
    upstreamBusy.status === 503 &&
      upstreamBusy.body?.code === 'E_BUG_REPORT_UNAVAILABLE' &&
      upstreamBusy.body?.retryAfterSec === 30 &&
      upstreamBusy.headers.get('retry-after') === '30',
    'GitHub 403 remaining=0 maps to 503 E_BUG_REPORT_UNAVAILABLE with retryAfterSec'
  );
  mock.state.issueResponder = null;

  // Token mint failure maps to 502 and never leaks
  const tokenFailureHandler = createBugReportWorkerHandler({ cache: null });
  mock.state.tokenResponder = () => ({
    status: 500,
    body: { message: 'TOKEN_UPSTREAM_SECRET_DETAIL' },
  });
  const tokenFail = await callWorker(
    tokenFailureHandler,
    env,
    makeRequest(uniquePayload())
  );
  check(
    tokenFail.status === 502 && tokenFail.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'installation token mint failure returns 502 E_BUG_REPORT_UPSTREAM_ERROR'
  );
  check(
    !tokenFail.text.includes('TOKEN_UPSTREAM_SECRET_DETAIL') &&
      !tokenFail.text.includes('BEGIN RSA PRIVATE KEY'),
    'token mint failure response never leaks upstream detail or key'
  );
  mock.state.tokenResponder = null;

  // Lazy caches.default resolution + explicit deps.cache override
  {
    const hadCaches = Object.prototype.hasOwnProperty.call(globalThis, 'caches');
    const originalCaches = globalThis.caches;
    try {
      delete globalThis.caches;
      const lazyHandler = createBugReportWorkerHandler();
      const lazyKeys = [];
      const lazyCache = {
        async match() {
          return null;
        },
        async put(key) {
          lazyKeys.push(String(key));
          return undefined;
        },
      };
      globalThis.caches = { default: lazyCache };
      const lazyRes = await callWorker(lazyHandler, env, makeRequest(uniquePayload()));
      check(
        lazyRes.status === 201 &&
          lazyKeys.some((key) => key.includes('bug-report-dedupe.internal/sub/')) &&
          lazyKeys.some((key) => key.includes('bug-report-dedupe.internal/content/')),
        'caches.default is resolved lazily at request time (handler created before global cache existed)'
      );
      const explicitKeys = [];
      const explicitHandler = createBugReportWorkerHandler({
        cache: {
          async match() {
            return null;
          },
          async put(key) {
            explicitKeys.push(String(key));
            return undefined;
          },
        },
      });
      const lazyKeysBeforeExplicit = lazyKeys.length;
      const explicitRes = await callWorker(explicitHandler, env, makeRequest(uniquePayload()));
      check(
        explicitRes.status === 201 &&
          explicitKeys.length === 2 &&
          lazyKeys.length === lazyKeysBeforeExplicit,
        'explicit deps.cache override still wins over globalThis.caches.default'
      );
    } finally {
      if (hadCaches) {
        globalThis.caches = originalCaches;
      } else {
        delete globalThis.caches;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Negative mutation controls
  // -------------------------------------------------------------------------
  // 5a. Stripped confirmPublic check
  {
    const mutated = withSourceMutations([
      {
        file: 'index.mjs',
        from: 'if (input.confirmPublic !== true) {',
        to: 'if (false) {',
        label: 'strip confirmPublic check',
      },
    ]);
    const mod = await import(mutated.indexUrl);
    const mutatedHandler = mod.createBugReportWorkerHandler({ cache: null });
    const res = await callWorker(
      mutatedHandler,
      env,
      makeRequest(validPayload({ confirmPublic: false }))
    );
    check(
      !(res.status === 400 && res.body?.code === 'E_BUG_REPORT_CONFIRM_REQUIRED'),
      'negative mutation control: stripped confirmPublic check is caught'
    );
  }

  // 5b. Stripped sensitive-content check
  {
    const mutated = withSourceMutations([
      {
        file: 'index.mjs',
        from: 'const scan = scanSensitiveContent(report);\n    if (!scan.ok) {',
        to: 'const scan = scanSensitiveContent(report);\n    if (false) {',
        label: 'strip sensitive check',
      },
    ]);
    const mod = await import(mutated.indexUrl);
    const mutatedHandler = mod.createBugReportWorkerHandler({ cache: null });
    const res = await callWorker(
      mutatedHandler,
      env,
      makeRequest(
        uniquePayload({
          steps: '1. Open settings\n2. Paste alice@company.com\n3. Save',
        })
      )
    );
    check(
      !(res.status === 422 && res.body?.code === 'E_BUG_REPORT_SENSITIVE_CONTENT'),
      'negative mutation control: stripped sensitive-content check is caught'
    );
  }

  // 5c. Mutated FIXED_REPO
  {
    const mutated = withSourceMutations([
      {
        file: 'githubApp.mjs',
        from: 'export const FIXED_REPO = `${FIXED_OWNER}/${FIXED_REPO_NAME}`;',
        to: "export const FIXED_REPO = 'haoyiyin/other-repo';",
        label: 'mutate FIXED_REPO',
      },
    ]);
    const mod = await import(mutated.indexUrl);
    const mutatedHandler = mod.createBugReportWorkerHandler({ cache: null });
    const issueCountBefore = mock.state.issueRequests.length;
    const res = await callWorker(mutatedHandler, env, makeRequest(uniquePayload()));
    const lastUrl = mock.state.issueRequests[mock.state.issueRequests.length - 1]?.url;
    check(
      res.status !== 201 &&
        (lastUrl === '/repos/haoyiyin/other-repo/issues' ||
          mock.state.issueRequests.length === issueCountBefore),
      'negative mutation control: mutated FIXED_REPO is caught'
    );
  }

  // 5d. PAT acceptance regression
  {
    const mutated = withSourceMutations([
      {
        file: 'githubApp.mjs',
        from:
          'export function parseGitHubAppConfig(env) {\n  if (env === null || typeof env !== \'object\') {',
        to:
          "export function parseGitHubAppConfig(env) {\n  if (env && typeof env === 'object' && typeof env.GITHUB_ISSUES_TOKEN === 'string' && env.GITHUB_ISSUES_TOKEN) {\n    return { configured: true, appId: '1', installationId: '1', privateKeyPem: 'irrelevant' };\n  }\n  if (env === null || typeof env !== 'object') {",
        label: 'accept PAT as configured',
      },
    ]);
    const mutatedGithubApp = await import(mutated.githubAppUrl);
    const cleanPat = parseGitHubAppConfig(patOnlyEnv);
    const mutatedPat = mutatedGithubApp.parseGitHubAppConfig(patOnlyEnv);
    check(
      cleanPat.configured === false && mutatedPat.configured === true,
      'negative mutation control: PAT acceptance regression is caught'
    );
  }

  // 5e. Arbitrary HTTPS GitHub API host regression
  {
    const mutated = withSourceMutations([
      {
        file: 'githubApp.mjs',
        from:
          "    if (url.origin !== DEFAULT_GITHUB_API_BASE_URL) {\n      throw new Error('HTTPS GitHub API base URL must be exactly https://api.github.com.');\n    }",
        to:
          "    if (false) {\n      throw new Error('HTTPS GitHub API base URL must be exactly https://api.github.com.');\n    }",
        label: 'allow arbitrary HTTPS GitHub API host',
      },
    ]);
    const mutatedGithubApp = await import(mutated.githubAppUrl);
    let mutatedAccepted = false;
    try {
      mutatedAccepted =
        mutatedGithubApp.validateGitHubApiBaseUrl('https://other.example.com') ===
        'https://other.example.com';
    } catch {
      mutatedAccepted = false;
    }
    let cleanRejected = false;
    try {
      validateGitHubApiBaseUrl('https://other.example.com');
    } catch {
      cleanRejected = true;
    }
    check(
      cleanRejected && mutatedAccepted,
      'negative mutation control: arbitrary HTTPS GitHub API host allowlist regression is caught'
    );
  }
}

try {
  await main();
} catch (err) {
  assertionCount += 1;
  failureCount += 1;
  console.error(`FAIL: unhandled selfcheck error: ${err && err.stack ? err.stack : err}`);
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // ignore cleanup errors
    }
  }
  // Avoid open keep-alive handles keeping the process alive after all checks.
  const timer = setTimeout(() => {}, 0);
  if (typeof timer.unref === 'function') timer.unref();
}

console.log(`\n${assertionCount} assertions, ${failureCount} failures`);
process.exit(failureCount === 0 ? 0 : 1);
