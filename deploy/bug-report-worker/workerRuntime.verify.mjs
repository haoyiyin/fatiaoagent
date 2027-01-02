/**
 * Real local Cloudflare workerd runtime verification for deploy/bug-report-worker.
 *
 * Why: pure-Node handler tests cannot prove that the Worker module loads inside
 * real workerd/V8, that `crypto.subtle` accepts a real GitHub-style PKCS#1 PEM,
 * that native Cloudflare `ratelimits` bindings enforce limits, or that
 * `caches.default` is wired. This harness boots real Miniflare/workerd
 * instances against a loopback mock GitHub App API, with ephemeral RSA-2048
 * keys and zero external network access.
 *
 * Requires /data/home/cf-tools Miniflare (or CF_TOOLS_MINIFLARE pointing to
 * miniflare/dist/src/index.js); fails loudly if unavailable.
 *
 * Run: node deploy/bug-report-worker/workerRuntime.verify.mjs
 */
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.join(__dirname, 'src');

let assertionCount = 0;
let failureCount = 0;
const cleanups = [];
const miniflareInstances = [];
const mockGitHubToken = 'ghs_runtime_mock_installation_token_abc123';

function check(condition, label) {
  assertionCount += 1;
  if (condition) {
    console.log(`PASS: ${label}`);
  } else {
    failureCount += 1;
    console.error(`FAIL: ${label}`);
  }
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

function loadMiniflare() {
  const configured =
    process.env.CF_TOOLS_MINIFLARE ||
    '/data/home/cf-tools/node_modules/miniflare/dist/src/index.js';
  const resolved = path.resolve(configured);
  let mod;
  try {
    const require = createRequire(import.meta.url);
    mod = require(resolved);
  } catch (err) {
    console.error(`FAIL: unable to load Miniflare from ${resolved}: ${err?.message || err}`);
    process.exit(1);
  }
  const Miniflare = mod.Miniflare ?? mod.default?.Miniflare ?? mod.default;
  if (typeof Miniflare !== 'function') {
    console.error(`FAIL: ${resolved} did not export Miniflare constructor`);
    process.exit(1);
  }
  return Miniflare;
}

async function startMockGitHub(publicKeyPem) {
  const state = {
    tokenRequests: [],
    issueRequests: [],
    issueCounter: 0,
    issueResponder: null,
    issueDelayMs: 0,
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
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          token: mockGitHubToken,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        })
      );
      return;
    }

    if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(req.url)) {
      state.issueRequests.push(record);
      if (typeof state.issueDelayMs === 'number' && state.issueDelayMs > 0) {
        await delay(state.issueDelayMs);
      }
      let result;
      if (state.issueResponder) {
        result = await state.issueResponder(record, state);
      } else {
        state.issueCounter += 1;
        result = {
          status: 201,
          body: {
            number: state.issueCounter,
            html_url: `https://github.com/haoyiyin/fatiaoagent/issues/${state.issueCounter}`,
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

function buildManifest() {
  const modules = {};
  for (const file of ['index.mjs', 'githubApp.mjs', 'sensitiveCheck.mjs']) {
    modules[file] = {
      type: 'esm',
      contents: readFileSync(path.join(SRC_DIR, file), 'utf8'),
    };
  }
  // workerd treats every named export of the main module as an entrypoint;
  // the Worker source exports constants/helpers for tests, so the manifest
  // entry module simply re-exports its default handler while running the real
  // src/index.mjs module directly inside workerd.
  modules['entry.mjs'] = {
    type: 'esm',
    contents: "import worker from './index.mjs';\nexport default worker;\n",
  };
  return { mainModule: 'entry.mjs', modulesRoot: SRC_DIR, modules };
}

function createInstance(Miniflare, bindings, rateLimits = {}) {
  const env = {};
  for (const [key, value] of Object.entries(bindings)) {
    env[key] = { type: 'text', value: String(value) };
  }
  const ipLimit = rateLimits.ip ?? { namespace: '1001', limit: 5, period: 60 };
  const globalLimit = rateLimits.global ?? { namespace: '1002', limit: 30, period: 60 };
  env.BUG_REPORT_IP_LIMITER = {
    type: 'rate-limit',
    namespace: ipLimit.namespace,
    simple: { limit: ipLimit.limit, period: ipLimit.period },
  };
  env.BUG_REPORT_GLOBAL_LIMITER = {
    type: 'rate-limit',
    namespace: globalLimit.namespace,
    simple: { limit: globalLimit.limit, period: globalLimit.period },
  };
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    logRequests: false,
    telemetry: { enabled: false },
    // Never let Miniflare fetch the real Request.cf payload from Cloudflare;
    // tests use an in-memory placeholder only.
    cf: {},
    workers: [
      {
        config: {
          name: 'fatiaoagent-feedback-runtime-test',
          compatibilityDate: '2026-12-01',
          manifest: buildManifest(),
          env,
        },
      },
    ],
  });
  miniflareInstances.push(mf);
  return mf;
}

let submissionCounter = 0;
function nextSubmissionId() {
  submissionCounter += 1;
  return `runtime_submission_${String(submissionCounter).padStart(12, '0')}`;
}

function uniquePayload(overrides = {}) {
  const tag = `rt${String(submissionCounter + 1).padStart(8, '0')}`;
  const submissionId = overrides.clientSubmissionId ?? nextSubmissionId();
  return {
    title: `Runtime crash report ${tag}`,
    steps: `1. Open the app (${tag})\n2. Open settings\n3. Observe the crash`,
    expected: `Settings window opens normally (${tag})`,
    actual: `Application exits immediately (${tag})`,
    confirmPublic: true,
    clientSubmissionId: submissionId,
    locale: 'en-US',
    website: '',
    ...overrides,
  };
}

async function httpJson(baseUrl, method, pathName, options = {}) {
  const headers = new Headers(options.headers || {});
  let body;
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(new URL(pathName, baseUrl), {
    method,
    headers,
    body: method === 'GET' ? undefined : body,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, headers: response.headers, body: parsed, text };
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
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKeyPem,
    Buffer.from(parts[2], 'base64url')
  );
  return {
    ok:
      valid &&
      header.alg === 'RS256' &&
      header.typ === 'JWT' &&
      payload.iss === expectedIss &&
      Number.isInteger(payload.iat) &&
      Number.isInteger(payload.exp) &&
      payload.exp - payload.iat === 600,
    header,
    payload,
  };
}

function checkSecurityHeaders(res, label) {
  check(
    res.headers.get('content-type') === 'application/json; charset=utf-8',
    `${label}: Content-Type security header`
  );
  check(res.headers.get('cache-control') === 'no-store', `${label}: Cache-Control no-store`);
  check(
    res.headers.get('x-content-type-options') === 'nosniff',
    `${label}: X-Content-Type-Options nosniff`
  );
}

async function main() {
  const Miniflare = loadMiniflare();
  const APP_ID = '1234567';
  const INSTALLATION_ID = '999001';

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  // Emit the GitHub-downloaded `.pem` shape (PKCS#1 RSA PRIVATE KEY) to prove
  // the real workerd V8 crypto.subtle path handles `BEGIN RSA PRIVATE KEY`.
  const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  check(
    pkcs1Pem.includes('-----BEGIN RSA PRIVATE KEY-----'),
    'runtime test uses an ephemeral PKCS#1 RSA-2048 private key (GitHub .pem shape)'
  );
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  // -------------------------------------------------------------------------
  // 1. wrangler.jsonc structural audit
  // -------------------------------------------------------------------------
  const wranglerRaw = readFileSync(path.join(__dirname, 'wrangler.jsonc'), 'utf8');
  let wrangler;
  try {
    wrangler = JSON.parse(stripJsonc(wranglerRaw));
  } catch (err) {
    check(false, `wrangler.jsonc parses as JSONC: ${err?.message || err}`);
    wrangler = null;
  }
  check(Boolean(wrangler), 'wrangler.jsonc parses as JSONC');
  if (wrangler) {
    check(wrangler.name === 'fatiaoagent-feedback', 'wrangler.jsonc name is fatiaoagent-feedback');
    check(wrangler.main === 'src/index.mjs', 'wrangler.jsonc main is src/index.mjs');
    check(
      wrangler.compatibility_date === '2026-12-01',
      'wrangler.jsonc compatibility_date is 2026-12-01'
    );
    const rl = Array.isArray(wrangler.ratelimits) ? wrangler.ratelimits : [];
    const ipRl = rl.find((entry) => entry.name === 'BUG_REPORT_IP_LIMITER');
    const globalRl = rl.find((entry) => entry.name === 'BUG_REPORT_GLOBAL_LIMITER');
    check(
      Boolean(ipRl) &&
        ipRl.namespace_id === '1001' &&
        ipRl.simple?.limit === 5 &&
        ipRl.simple?.period === 60,
      'wrangler.jsonc declares native BUG_REPORT_IP_LIMITER (1001, 5/60s)'
    );
    check(
      Boolean(globalRl) &&
        globalRl.namespace_id === '1002' &&
        globalRl.simple?.limit === 30 &&
        globalRl.simple?.period === 60,
      'wrangler.jsonc declares native BUG_REPORT_GLOBAL_LIMITER (1002, 30/60s)'
    );
    check(
      !Object.prototype.hasOwnProperty.call(wrangler, 'd1_databases') &&
        !Object.prototype.hasOwnProperty.call(wrangler, 'kv_namespaces') &&
        !Object.prototype.hasOwnProperty.call(wrangler, 'account_id'),
      'wrangler.jsonc has no D1, KV, or hardcoded account_id'
    );
    check(
      wrangler.vars?.GITHUB_API_BASE_URL === 'https://api.github.com' &&
        !Object.prototype.hasOwnProperty.call(wrangler.vars || {}, 'GITHUB_APP_PRIVATE_KEY') &&
        !Object.prototype.hasOwnProperty.call(wrangler.vars || {}, 'GITHUB_ISSUES_TOKEN'),
      'wrangler.jsonc vars contain only non-secret defaults'
    );
    check(
      !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/.test(
        wranglerRaw
      ),
      'wrangler.jsonc contains no private keys or PAT-shaped secrets'
    );
  }

  const mock = await startMockGitHub(publicKeyPem);

  // -------------------------------------------------------------------------
  // 2. Unconfigured workerd instance (even with a fake PAT binding)
  // -------------------------------------------------------------------------
  const unconfigured = createInstance(Miniflare, {
    GITHUB_API_BASE_URL: mock.url,
    GITHUB_ISSUES_TOKEN: 'ghp_fake_pat_12345678901234567890',
    IP_RATE_LIMIT_PERIOD_SEC: '60',
    GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
  });
  const unconfiguredUrl = (await unconfigured.ready).toString();
  const unconfiguredHealth = await httpJson(unconfiguredUrl, 'GET', '/healthz');
  check(
    unconfiguredHealth.status === 200 &&
      unconfiguredHealth.body?.configured === false &&
      unconfiguredHealth.body?.authMode === 'github_app' &&
      unconfiguredHealth.body?.repo === 'haoyiyin/fatiaoagent',
    'unconfigured workerd /healthz reports configured:false even with GITHUB_ISSUES_TOKEN'
  );
  const unconfiguredPost = await httpJson(
    unconfiguredUrl,
    'POST',
    '/api/public/fatiaoagent/bug-reports',
    {
      headers: { 'CF-Connecting-IP': '203.0.113.1' },
      body: uniquePayload(),
    }
  );
  check(
    unconfiguredPost.status === 503 &&
      unconfiguredPost.body?.code === 'E_BUG_REPORT_UNAVAILABLE',
    'unconfigured workerd POST (with fake PAT) returns 503 E_BUG_REPORT_UNAVAILABLE'
  );
  check(
    mock.state.tokenRequests.length === 0 && mock.state.issueRequests.length === 0,
    'unconfigured workerd instance makes zero mock GitHub calls'
  );
  await unconfigured.dispose();

  // -------------------------------------------------------------------------
  // 3. Configured workerd instance (PKCS#1 + GitHub App + native ratelimits)
  // -------------------------------------------------------------------------
  const configured = createInstance(Miniflare, {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
    GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
    GITHUB_API_BASE_URL: mock.url,
    IP_RATE_LIMIT_PERIOD_SEC: '60',
    GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
    ISOLATE_IP_MAX_REQUESTS: '1000',
    ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
  });
  const configuredUrl = (await configured.ready).toString();
  const submitPath = '/api/public/fatiaoagent/bug-reports';

  const health = await httpJson(configuredUrl, 'GET', '/healthz');
  check(
    health.status === 200 &&
      health.body?.ok === true &&
      health.body?.configured === true &&
      health.body?.authMode === 'github_app' &&
      health.body?.repo === 'haoyiyin/fatiaoagent' &&
      health.body?.rateLimitBinding?.ip === true &&
      health.body?.rateLimitBinding?.global === true,
    'configured workerd /healthz reports configured GitHub App + native limiters'
  );
  checkSecurityHeaders(health, 'workerd /healthz');

  // Happy path
  const happyReport = uniquePayload();
  const happy = await httpJson(configuredUrl, 'POST', submitPath, {
    headers: {
      'CF-Connecting-IP': '203.0.113.10',
      Cookie: 'CLIENT_COOKIE_SECRET',
      Authorization: 'Bearer CLIENT_AUTH_SECRET',
    },
    body: happyReport,
  });
  check(
    happy.status === 201 &&
      happy.body?.ok === true &&
      happy.body?.issueNumber === 1 &&
      happy.body?.issueUrl === 'https://github.com/haoyiyin/fatiaoagent/issues/1' &&
      happy.body?.deduplicated === false,
    'workerd happy path returns 201 with exact fixed-repo Issue #1 receipt'
  );
  checkSecurityHeaders(happy, 'workerd happy resp');
  check(
    mock.state.tokenRequests.length === 1 && mock.state.issueRequests.length === 1,
    'workerd happy path makes one token exchange and one issue creation call'
  );

  const tokenReq = mock.state.tokenRequests[0];
  check(
    tokenReq.url === `/app/installations/${INSTALLATION_ID}/access_tokens`,
    'workerd token request hits loopback mock installation access_tokens endpoint'
  );
  const tokenAuth = tokenReq.headers.authorization || '';
  const jwt = tokenAuth.startsWith('Bearer ') ? tokenAuth.slice('Bearer '.length) : '';
  const verifiedJwt = verifyJwt(jwt, publicKeyPem, APP_ID);
  check(
    verifiedJwt.ok,
    'workerd GitHub App JWT (PKCS#1 key via crypto.subtle) verifies RS256 with public key'
  );
  check(
    JSON.stringify(tokenReq.jsonBody) ===
      JSON.stringify({ repositories: ['fatiaoagent'], permissions: { issues: 'write' } }),
    'workerd installation token request is scoped to fatiaoagent issues:write'
  );
  const issueReq = mock.state.issueRequests[0];
  check(
    issueReq.url === '/repos/haoyiyin/fatiaoagent/issues' &&
      issueReq.headers.authorization === `Bearer ${mockGitHubToken}` &&
      JSON.stringify(issueReq.jsonBody?.labels) === JSON.stringify(['bug']),
    'workerd issue request uses installation token, fixed repo, and bug label'
  );
  check(
    issueReq.headers.cookie === undefined &&
      issueReq.headers['cf-connecting-ip'] === undefined &&
      !JSON.stringify(issueReq.headers).includes('CLIENT_COOKIE_SECRET') &&
      !JSON.stringify(issueReq.headers).includes('CLIENT_AUTH_SECRET'),
    'workerd does not forward client cookie/auth/IP headers to GitHub'
  );

  // Real Cache API write check via Miniflare getCaches
  try {
    const cachesApi = await configured.getCaches();
    const submissionHash = crypto
      .createHash('sha256')
      .update(happyReport.clientSubmissionId)
      .digest('hex');
    const cacheKey = `https://bug-report-dedupe.internal/sub/${submissionHash}`;
    let cachedEntry = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      cachedEntry = await cachesApi.default.match(cacheKey);
      if (cachedEntry) break;
      await delay(50);
    }
    check(
      Boolean(cachedEntry),
      'workerd caches.default stores the submission receipt under the dedupe key'
    );
  } catch (err) {
    check(false, `workerd caches.default receipt check failed: ${err?.message || err}`);
  }

  // Sensitive content
  const sensitive = await httpJson(configuredUrl, 'POST', submitPath, {
    headers: { 'CF-Connecting-IP': '203.0.113.11' },
    body: uniquePayload({
      steps: '1. Open settings\n2. Paste alice@company.com and sk-proj-runtimekey1234567890abcdef\n3. Save',
    }),
  });
  check(
    sensitive.status === 422 &&
      sensitive.body?.code === 'E_BUG_REPORT_SENSITIVE_CONTENT' &&
      sensitive.body?.categories?.includes('email') &&
      sensitive.body?.categories?.includes('credential'),
    'workerd sensitive content returns 422 E_BUG_REPORT_SENSITIVE_CONTENT'
  );
  check(
    !sensitive.text.includes('alice@company.com') &&
      !sensitive.text.includes('sk-proj-runtimekey1234567890abcdef'),
    'workerd sensitive response echoes zero secret values'
  );
  check(
    mock.state.tokenRequests.length === 1 && mock.state.issueRequests.length === 1,
    'workerd sensitive content makes zero GitHub calls'
  );

  // Concurrent double-click same clientSubmissionId
  mock.state.issueDelayMs = 150;
  const sameIdReport = uniquePayload();
  const issueCountBeforeSameId = mock.state.issueRequests.length;
  const [sameA, sameB] = await Promise.all([
    httpJson(configuredUrl, 'POST', submitPath, {
      headers: { 'CF-Connecting-IP': '203.0.113.12' },
      body: sameIdReport,
    }),
    httpJson(configuredUrl, 'POST', submitPath, {
      headers: { 'CF-Connecting-IP': '203.0.113.12' },
      body: sameIdReport,
    }),
  ]);
  mock.state.issueDelayMs = 0;
  const sameStatuses = [sameA.status, sameB.status].sort((a, b) => a - b);
  check(
    JSON.stringify(sameStatuses) === JSON.stringify([200, 201]) &&
      sameA.body?.issueNumber === sameB.body?.issueNumber &&
      sameA.body?.issueUrl === sameB.body?.issueUrl &&
      (sameA.body?.deduplicated === true || sameB.body?.deduplicated === true),
    'workerd concurrent double-click same ID returns matching Issue receipt with deduplicated:true'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeSameId + 1,
    'workerd concurrent double-click same ID creates exactly one GitHub Issue'
  );

  // Concurrent identical content different IDs
  mock.state.issueDelayMs = 150;
  const contentBase = uniquePayload();
  const contentReportA = { ...contentBase, clientSubmissionId: nextSubmissionId() };
  const contentReportB = {
    ...contentBase,
    clientSubmissionId: nextSubmissionId(),
  };
  const issueCountBeforeContentDup = mock.state.issueRequests.length;
  const [contentA, contentB] = await Promise.all([
    httpJson(configuredUrl, 'POST', submitPath, {
      headers: { 'CF-Connecting-IP': '203.0.113.13' },
      body: contentReportA,
    }),
    httpJson(configuredUrl, 'POST', submitPath, {
      headers: { 'CF-Connecting-IP': '203.0.113.13' },
      body: contentReportB,
    }),
  ]);
  mock.state.issueDelayMs = 0;
  const contentWinner = contentA.status === 201 ? contentA : contentB;
  const contentLoser = contentA.status === 201 ? contentB : contentA;
  check(
    contentWinner.status === 201 &&
      contentLoser.status === 409 &&
      contentLoser.body?.code === 'E_BUG_REPORT_DUPLICATE',
    'workerd concurrent identical content different IDs returns one 201 and one 409 duplicate'
  );
  check(
    !contentLoser.text.includes('https://github.com/') &&
      !contentLoser.text.includes(`issues/${contentWinner.body?.issueNumber}`),
    'workerd 409 duplicate response leaks no prior Issue URL or number'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeContentDup + 1,
    'workerd concurrent identical content creates exactly one GitHub Issue'
  );

  // Downstream 500 -> 502 (no secret leak) -> retry succeeds
  const retryReport = uniquePayload();
  mock.state.issueResponder = () => ({
    status: 500,
    body: { message: 'UPSTREAM_RUNTIME_SECRET_DETAIL' },
  });
  const issueCountBeforeFailure = mock.state.issueRequests.length;
  const failed = await httpJson(configuredUrl, 'POST', submitPath, {
    headers: { 'CF-Connecting-IP': '203.0.113.14' },
    body: retryReport,
  });
  const tokenJwt = (mock.state.tokenRequests[0]?.headers.authorization || '').replace(/^Bearer /, '');
  check(
    failed.status === 502 &&
      failed.body?.code === 'E_BUG_REPORT_UPSTREAM_ERROR' &&
      !failed.text.includes('UPSTREAM_RUNTIME_SECRET_DETAIL') &&
      !failed.text.includes(mockGitHubToken) &&
      !failed.text.includes(tokenJwt) &&
      !failed.text.includes('BEGIN RSA PRIVATE KEY') &&
      !failed.text.includes(pkcs1Pem.slice(30, 80)),
    'workerd downstream 500 returns 502 E_BUG_REPORT_UPSTREAM_ERROR with zero secret leak'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeFailure + 1,
    'workerd downstream 500 attempted issue creation once'
  );
  mock.state.issueResponder = null;
  const recovered = await httpJson(configuredUrl, 'POST', submitPath, {
    headers: { 'CF-Connecting-IP': '203.0.113.15' },
    body: retryReport,
  });
  check(
    recovered.status === 201 &&
      recovered.body?.ok === true &&
      recovered.body?.issueUrl ===
        `https://github.com/haoyiyin/fatiaoagent/issues/${recovered.body?.issueNumber}`,
    'workerd retry with same clientSubmissionId after 502 succeeds'
  );
  check(
    mock.state.issueRequests.length === issueCountBeforeFailure + 2,
    'workerd recovered retry creates a fresh Issue (failure not cached)'
  );

  await configured.dispose();

  // -------------------------------------------------------------------------
  // 4. Real native workerd ratelimits binding enforcement
  // -------------------------------------------------------------------------
  const tokenCountBeforeLimit = mock.state.tokenRequests.length;
  const issueCountBeforeLimit = mock.state.issueRequests.length;
  const rateLimited = createInstance(
    Miniflare,
    {
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
      GITHUB_API_BASE_URL: mock.url,
      IP_RATE_LIMIT_PERIOD_SEC: '60',
      GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
      ISOLATE_IP_MAX_REQUESTS: '1000',
      ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    },
    {
      ip: { namespace: '2001', limit: 2, period: 60 },
      global: { namespace: '2002', limit: 30, period: 60 },
    }
  );
  const rateLimitedUrl = (await rateLimited.ready).toString();
  const rateResponses = [];
  for (let i = 0; i < 3; i += 1) {
    rateResponses.push(
      await httpJson(rateLimitedUrl, 'POST', submitPath, {
        headers: { 'CF-Connecting-IP': '198.51.100.77' },
        body: uniquePayload({
          steps: '1. Open settings\n2. Paste alice@company.com\n3. Save',
        }),
      })
    );
  }
  check(
    rateResponses[0].status === 422 &&
      rateResponses[1].status === 422 &&
      rateResponses[2].status === 429 &&
      rateResponses[2].body?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      rateResponses[2].body?.retryAfterSec === 60 &&
      rateResponses[2].headers.get('retry-after') === '60',
    'real workerd native ratelimits binding rejects 3rd request from same CF-Connecting-IP with 429 + Retry-After'
  );
  check(
    mock.state.tokenRequests.length === tokenCountBeforeLimit &&
      mock.state.issueRequests.length === issueCountBeforeLimit,
    'native workerd rate-limit instance made zero GitHub calls'
  );
  await rateLimited.dispose();
}

try {
  await main();
} catch (err) {
  assertionCount += 1;
  failureCount += 1;
  console.error(`FAIL: unhandled runtime verify error: ${err && err.stack ? err.stack : err}`);
} finally {
  for (const mf of miniflareInstances) {
    try {
      await mf.dispose();
    } catch {
      // ignore dispose errors during cleanup
    }
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // ignore cleanup errors
    }
  }
}

console.log(`\n${assertionCount} assertions, ${failureCount} failures`);
process.exit(failureCount === 0 ? 0 : 1);
