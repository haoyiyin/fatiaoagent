/**
 * Selfcheck for deploy/bug-report-relay/relay.mjs.
 *
 * Why: the hosted bug-report relay is a public, unauthenticated ingress that holds a
 * server-side GitHub token. This gate verifies its frozen wire contract, privacy/schema
 * guard, idempotency/concurrency behavior, content-hash duplicate protection, rate limits,
 * upstream failure handling, URL validation, and negative controls using only local
 * loopback mock servers (no external network calls).
 *
 * Run: node deploy/bug-report-relay/relay.selfcheck.mjs
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  FIXED_REPO,
  DEFAULT_GITHUB_API_BASE_URL,
  HEALTH_PATH,
  SUBMIT_PATH,
  BUG_REPORT_LIMITS,
  validateGitHubApiBaseUrl,
  validateBugReportPayload,
  formatGitHubIssueBody,
  startBugReportRelayServer,
} from './relay.mjs';

const TOKEN = 'SYNTHETIC_TEST_TOKEN';
const CLIENT_SECRET = 'CLIENT_HEADER_VALUE_DO_NOT_FORWARD';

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
  const tag = nextSubmissionId().slice(-8);
  return validPayload({
    title: `Bug report ${tag}`,
    steps: `Step one for ${tag}\nStep two for ${tag}\nStep three`,
    expected: `Expected behavior for ${tag}`,
    actual: `Actual behavior for ${tag}`,
    ...overrides,
  });
}

function objectLeaksSecret(value, secret) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return typeof text === 'string' && text.includes(secret);
}

function responseLeaksSecret(res, secret) {
  if (objectLeaksSecret(res.text, secret)) return true;
  for (const value of res.headers.values()) {
    if (String(value).includes(secret)) return true;
  }
  return false;
}

async function startMockGitHub() {
  const requests = [];
  let issueCounter = 0;
  let responder = null;
  let delayMs = 0;

  const defaultResponse = () => {
    issueCounter += 1;
    return {
      status: 201,
      body: {
        number: issueCounter,
        html_url: `https://github.com/${FIXED_REPO}/issues/${issueCounter}`,
      },
    };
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
    requests.push(record);

    if (delayMs > 0) await delay(delayMs);
    let result;
    try {
      result = responder ? await responder(record, requests.length) : defaultResponse();
    } catch {
      result = { status: 500, body: { message: 'mock error' } };
    }
    if (result === 'DROP') {
      req.socket.destroy();
      return;
    }
    const status = result.status ?? 201;
    const headers = { 'Content-Type': 'application/json', ...(result.headers || {}) };
    const payload =
      result.rawBody !== undefined
        ? result.rawBody
        : result.body !== undefined
          ? JSON.stringify(result.body)
          : '';
    res.writeHead(status, headers);
    res.end(payload);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = server.address().port;
  const close = () =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close,
    setResponder(fn) {
      responder = fn;
    },
    setDelayMs(ms) {
      delayMs = ms;
    },
  };
}

async function startEnv(overrides = {}) {
  const mock = await startMockGitHub();
  const relay = await startBugReportRelayServer({
    host: '127.0.0.1',
    port: 0,
    githubToken: TOKEN,
    githubApiBaseUrl: mock.url,
    ipMaxRequests: 1000,
    ipDailyMaxRequests: 1000,
    globalMaxRequests: 1000,
    ...overrides,
  });
  const env = {
    mock,
    relay,
    url: relay.url,
    close: async () => {
      try {
        await relay.close();
      } catch {
        // ignore close errors during cleanup
      }
      try {
        await mock.close();
      } catch {
        // ignore close errors during cleanup
      }
    },
  };
  cleanups.push(env.close);
  return env;
}

/**
 * Same wiring as `startEnv`, but over an arbitrary (mutated, in-memory) copy of
 * `relay.mjs`, so a negative control can observe the regressed behaviour through
 * a real loopback server instead of asserting on the minified source text.
 */
async function startEnvFromModule(module, overrides = {}) {
  const mock = await startMockGitHub();
  const relay = await module.startBugReportRelayServer({
    host: '127.0.0.1',
    port: 0,
    githubToken: TOKEN,
    githubApiBaseUrl: mock.url,
    ipMaxRequests: 1000,
    ipDailyMaxRequests: 1000,
    globalMaxRequests: 1000,
    ...overrides,
  });
  const env = {
    mock,
    relay,
    url: relay.url,
    close: async () => {
      try {
        await relay.close();
      } catch {
        // ignore close errors during cleanup
      }
      try {
        await mock.close();
      } catch {
        // ignore close errors during cleanup
      }
    },
  };
  cleanups.push(env.close);
  return env;
}

async function requestJson(env, method, path, options = {}) {
  const headers = { ...(options.headers || {}) };
  let payload;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
  } else if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
    if (!hasContentType) headers['Content-Type'] = 'application/json';
  } else if (method !== 'GET' && method !== 'HEAD') {
    payload = '';
  }
  const response = await fetch(`${env.url}${path}`, {
    method,
    headers,
    body: payload,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function testHealthAndUnconfigured() {
  const configuredEnv = await startEnv();
  try {
    const res = await requestJson(configuredEnv, 'GET', HEALTH_PATH);
    check(
      res.status === 200 && res.json?.ok === true && res.json?.configured === true,
      'health reports configured:true when token is set'
    );
    check(!responseLeaksSecret(res, TOKEN), 'health response never leaks token');
    check(res.headers.get('cache-control') === 'no-store', 'health response is no-store');
  } finally {
    await configuredEnv.close();
  }

  const unconfiguredEnv = await startEnv({ githubToken: '' });
  try {
    const health = await requestJson(unconfiguredEnv, 'GET', HEALTH_PATH);
    check(
      health.status === 200 && health.json?.ok === true && health.json?.configured === false,
      'health reports configured:false when token is absent'
    );
    const submit = await requestJson(unconfiguredEnv, 'POST', SUBMIT_PATH, {
      body: validPayload(),
    });
    check(
      submit.status === 503 &&
        submit.json?.ok === false &&
        submit.json?.code === 'E_BUG_REPORT_UNAVAILABLE' &&
        submit.json?.message === 'Bug report service is not configured.',
      'unconfigured relay fails closed with 503 E_BUG_REPORT_UNAVAILABLE'
    );
    check(
      unconfiguredEnv.mock.requests.length === 0,
      'unconfigured relay never calls upstream GitHub'
    );
    check(!responseLeaksSecret(submit, TOKEN), 'unconfigured error response leaks no token');
  } finally {
    await unconfiguredEnv.close();
  }
}

async function testHappyPath() {
  const env = await startEnv();
  try {
    const payload = validPayload();
    const res = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: payload,
      headers: {
        Authorization: `Bearer ${CLIENT_SECRET}`,
        Cookie: `session=${CLIENT_SECRET}`,
        'X-Forwarded-For': '198.51.100.77',
        'X-Custom-Client-Header': CLIENT_SECRET,
      },
    });
    check(
      res.status === 201 && res.json?.ok === true && res.json?.deduplicated === false,
      'happy path returns 201 with deduplicated:false'
    );
    check(
      Number.isInteger(res.json?.issueNumber) && res.json.issueNumber > 0,
      'happy path returns positive integer issueNumber'
    );
    const expectedUrl = `https://github.com/${FIXED_REPO}/issues/${res.json?.issueNumber}`;
    check(res.json?.issueUrl === expectedUrl, 'happy path returns validated GitHub issue URL');
    check(
      res.headers.get('cache-control') === 'no-store' &&
        res.headers.get('x-content-type-options') === 'nosniff',
      'success response has no-store and nosniff headers'
    );
    check(env.mock.requests.length === 1, 'happy path makes exactly one GitHub request');

    const gh = env.mock.requests[0];
    check(
      gh.method === 'POST' && gh.url === `/repos/${FIXED_REPO}/issues`,
      'GitHub request targets fixed repo issues endpoint'
    );
    check(
      gh.headers.authorization === `Bearer ${TOKEN}`,
      'GitHub request uses server-side bearer token'
    );
    check(
      gh.headers.accept === 'application/vnd.github+json' &&
        gh.headers['x-github-api-version'] === '2022-11-28',
      'GitHub request sets required API headers'
    );
    check(
      gh.headers['user-agent'] === 'fatiaoagent-bug-report-relay/1.0',
      'GitHub request uses relay user agent'
    );
    check(
      gh.headers.cookie === undefined &&
        gh.headers['x-forwarded-for'] === undefined &&
        gh.headers['x-custom-client-header'] === undefined,
      'client Cookie/X-Forwarded-For/custom headers are not forwarded'
    );
    check(
      !JSON.stringify(gh.headers).includes(CLIENT_SECRET),
      'client Authorization/Cookie values never forwarded upstream'
    );
    check(
      gh.jsonBody?.title === payload.title &&
        Array.isArray(gh.jsonBody?.labels) &&
        gh.jsonBody.labels.length === 1 &&
        gh.jsonBody.labels[0] === 'bug',
      'GitHub payload has trimmed title and bug label'
    );
    const expectedBody = formatGitHubIssueBody({
      steps: payload.steps,
      expected: payload.expected,
      actual: payload.actual,
    });
    check(gh.jsonBody?.body === expectedBody, 'GitHub payload uses exact formatted markdown body');
    check(
      formatGitHubIssueBody({ steps: 'S', expected: 'E', actual: 'A' }) ===
        '### Steps to Reproduce\nS\n\n### Expected Result\nE\n\n### Actual Result\nA\n\n---\n_Submitted anonymously via Fatiao Agent in-app bug report form._',
      'formatGitHubIssueBody matches frozen template'
    );
    check(!responseLeaksSecret(res, TOKEN), 'happy response never leaks server token');
  } finally {
    await env.close();
  }
}

async function testPrivacyAndSchemaRejections() {
  const env = await startEnv();
  const rejectedResponses = [];
  const reject = async (label, expectedStatus, expectedCode, options, expectedMessage) => {
    const res = await requestJson(
      env,
      options.method || 'POST',
      options.path || SUBMIT_PATH,
      options
    );
    rejectedResponses.push(res);
    const matches =
      res.status === expectedStatus &&
      res.json?.ok === false &&
      res.json?.code === expectedCode &&
      (expectedMessage === undefined || res.json?.message === expectedMessage);
    check(matches, label);
    return res;
  };

  try {
    const noConfirm = validPayload();
    delete noConfirm.confirmPublic;
    await reject(
      'missing confirmPublic returns 400 E_BUG_REPORT_CONFIRM_REQUIRED',
      400,
      'E_BUG_REPORT_CONFIRM_REQUIRED',
      { body: noConfirm },
      'Explicit public disclosure confirmation is required.'
    );
    await reject(
      'false confirmPublic returns 400 E_BUG_REPORT_CONFIRM_REQUIRED',
      400,
      'E_BUG_REPORT_CONFIRM_REQUIRED',
      { body: validPayload({ confirmPublic: false }) }
    );

    const unknownFields = [
      'logs',
      'session',
      'sessionId',
      'token',
      'email',
      'userId',
      'cookie',
      'repo',
    ];
    for (const field of unknownFields) {
      const payload = validPayload({ [field]: 'unexpected-value' });
      await reject(
        `unknown field "${field}" returns 400 E_BUG_REPORT_INVALID_INPUT`,
        400,
        'E_BUG_REPORT_INVALID_INPUT',
        { body: payload },
        'Unexpected field in request.'
      );
    }

    await reject(
      'non-empty website honeypot returns 400 E_BUG_REPORT_INVALID_INPUT',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ website: 'http://spam.example' }) },
      'Invalid submission.'
    );

    await reject(
      'title below minimum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ title: 'abcd' }) }
    );
    await reject(
      'title above maximum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ title: 'A'.repeat(121) }) }
    );
    await reject(
      'title with newline/control chars returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ title: 'Bad\ntitle here' }) }
    );
    await reject(
      'steps below minimum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ steps: 'short' }) }
    );
    await reject(
      'steps above maximum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ steps: 'S'.repeat(2001) }) }
    );
    await reject(
      'steps with NUL/control char returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ steps: 'Steps with bad \u0000 character' }) }
    );
    await reject(
      'expected below minimum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ expected: 'four' }) }
    );
    await reject(
      'expected above maximum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ expected: 'E'.repeat(1001) }) }
    );
    await reject(
      'actual below minimum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ actual: 'four' }) }
    );
    await reject(
      'actual above maximum length returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ actual: 'A'.repeat(1001) }) }
    );
    await reject(
      'invalid clientSubmissionId returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ clientSubmissionId: 'short' }) }
    );
    await reject(
      'invalid clientSubmissionId characters return 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ clientSubmissionId: 'bad id with spaces 1234' }) }
    );
    await reject(
      'invalid locale returns 400',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { body: validPayload({ locale: 'en_US' }) }
    );
    await reject(
      'JSON array body returns 400 E_BUG_REPORT_INVALID_INPUT',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { rawBody: '[]', headers: { 'Content-Type': 'application/json' } }
    );
    await reject(
      'malformed JSON body returns 400 E_BUG_REPORT_INVALID_INPUT',
      400,
      'E_BUG_REPORT_INVALID_INPUT',
      { rawBody: '{"title":', headers: { 'Content-Type': 'application/json' } }
    );

    const bigBody = JSON.stringify({
      ...validPayload(),
      padding: 'X'.repeat(17000),
    });
    check(Buffer.byteLength(bigBody) > BUG_REPORT_LIMITS.MAX_BODY_BYTES, 'oversize fixture exceeds 16 KiB');
    await reject(
      'payload > 16 KiB returns 413 E_BUG_REPORT_INVALID_INPUT',
      413,
      'E_BUG_REPORT_INVALID_INPUT',
      { rawBody: bigBody, headers: { 'Content-Type': 'application/json' } }
    );

    await reject(
      'non-JSON content-type returns 415 E_BUG_REPORT_INVALID_INPUT',
      415,
      'E_BUG_REPORT_INVALID_INPUT',
      {
        rawBody: JSON.stringify(validPayload()),
        headers: { 'Content-Type': 'text/plain' },
      }
    );
    await reject(
      'missing content-type returns 415 E_BUG_REPORT_INVALID_INPUT',
      415,
      'E_BUG_REPORT_INVALID_INPUT',
      {
        rawBody: JSON.stringify(validPayload()),
        headers: { 'Content-Type': '' },
      }
    );

    const wrongMethod = await requestJson(env, 'GET', SUBMIT_PATH);
    rejectedResponses.push(wrongMethod);
    check(wrongMethod.status === 405, 'GET on submit path returns 405');
    const wrongHealthMethod = await requestJson(env, 'POST', HEALTH_PATH);
    rejectedResponses.push(wrongHealthMethod);
    check(wrongHealthMethod.status === 405, 'POST on health path returns 405');
    const wrongPath = await requestJson(env, 'POST', '/api/public/fatiaoagent/other', {
      body: validPayload(),
    });
    rejectedResponses.push(wrongPath);
    check(wrongPath.status === 404, 'unknown path returns 404');

    check(
      env.mock.requests.length === 0,
      'all rejected requests make zero upstream GitHub calls'
    );
    check(
      rejectedResponses.every((res) => !responseLeaksSecret(res, TOKEN)),
      'no rejected response leaks server token'
    );

    const crlf = validateBugReportPayload(
      validPayload({ steps: 'Line one\r\nLine two\r\nLine three' })
    );
    check(
      crlf.ok === true && crlf.value.steps === 'Line one\nLine two\nLine three',
      'validateBugReportPayload normalizes CRLF to LF'
    );

    const charsetRes = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
    check(
      charsetRes.status === 201,
      'application/json with charset suffix is accepted'
    );
    check(env.mock.requests.length === 1, 'only the accepted charset request calls GitHub');
  } finally {
    await env.close();
  }
}

async function testIdempotencyAndConcurrency() {
  const env = await startEnv();
  try {
    const payloadA = uniquePayload();
    const first = await requestJson(env, 'POST', SUBMIT_PATH, { body: payloadA });
    check(
      first.status === 201 && first.json?.deduplicated === false,
      'first submission returns 201 deduplicated:false'
    );
    const firstIssueNumber = first.json?.issueNumber;
    const firstIssueUrl = first.json?.issueUrl;
    check(env.mock.requests.length === 1, 'first submission calls GitHub once');

    const replay = await requestJson(env, 'POST', SUBMIT_PATH, { body: payloadA });
    check(
      replay.status === 200 &&
        replay.json?.ok === true &&
        replay.json?.deduplicated === true &&
        replay.json?.issueNumber === firstIssueNumber &&
        replay.json?.issueUrl === firstIssueUrl,
      'sequential replay returns cached 200 receipt with deduplicated:true'
    );
    check(env.mock.requests.length === 1, 'sequential replay does not call GitHub again');

    env.mock.setDelayMs(120);
    const payloadB = uniquePayload();
    const beforeConcurrent = env.mock.requests.length;
    const [r1, r2] = await Promise.all([
      requestJson(env, 'POST', SUBMIT_PATH, { body: payloadB }),
      requestJson(env, 'POST', SUBMIT_PATH, { body: payloadB }),
    ]);
    const concurrent = [r1, r2];
    check(
      env.mock.requests.length === beforeConcurrent + 1,
      'concurrent same-id POSTs call GitHub only once'
    );
    check(
      concurrent.every(
        (res) => (res.status === 201 || res.status === 200) && res.json?.ok === true
      ),
      'concurrent same-id POSTs both succeed'
    );
    const numbers = new Set(concurrent.map((res) => res.json?.issueNumber));
    const urls = new Set(concurrent.map((res) => res.json?.issueUrl));
    check(
      numbers.size === 1 &&
        urls.size === 1 &&
        Number.isInteger([...numbers][0]) &&
        typeof [...urls][0] === 'string',
      'concurrent same-id POSTs receive the same issueNumber/issueUrl'
    );
    const dedupFlags = concurrent.map((res) => res.json?.deduplicated).sort();
    check(
      dedupFlags[0] === false && dedupFlags[1] === true,
      'concurrent same-id POSTs mark exactly one response deduplicated:true'
    );
    const statuses = concurrent.map((res) => res.status).sort((a, b) => a - b);
    check(
      statuses[0] === 200 && statuses[1] === 201,
      'concurrent same-id POSTs return one 201 and one 200'
    );
    check(
      !responseLeaksSecret(r1, TOKEN) && !responseLeaksSecret(r2, TOKEN),
      'idempotent responses leak no token'
    );
  } finally {
    await env.close();
  }
}

async function testContentHashDuplicate() {
  const env = await startEnv();
  try {
    const original = uniquePayload({
      title: 'Crashes on startup',
      steps: '1. Open app\n2. Click settings\n3. Wait',
      expected: 'Settings opens normally',
      actual: 'App exits immediately',
    });
    const first = await requestJson(env, 'POST', SUBMIT_PATH, { body: original });
    check(
      first.status === 201 && Number.isInteger(first.json?.issueNumber),
      'content-hash setup submission succeeds'
    );
    const issueUrl = first.json.issueUrl;
    const issueNumber = first.json.issueNumber;

    const duplicatePayload = validPayload({
      title: '  CRASHES   ON   STARTUP  ',
      steps: '1. open APP\n2.   Click   Settings\n3. Wait',
      expected: 'settings OPENS NORMALLY',
      actual: 'app EXITS immediately',
      clientSubmissionId: nextSubmissionId(),
    });
    const duplicate = await requestJson(env, 'POST', SUBMIT_PATH, { body: duplicatePayload });
    check(
      duplicate.status === 409 &&
        duplicate.json?.ok === false &&
        duplicate.json?.code === 'E_BUG_REPORT_DUPLICATE' &&
        duplicate.json?.message === 'A matching bug report was recently submitted.',
      'different id with normalized matching content returns 409 E_BUG_REPORT_DUPLICATE'
    );
    check(
      duplicate.json?.issueNumber === undefined && duplicate.json?.issueUrl === undefined,
      'duplicate response omits issue receipt fields'
    );
    check(
      !duplicate.text.includes(issueUrl) &&
        !duplicate.text.includes(String(issueNumber)) &&
        !duplicate.text.includes('github.com'),
      'duplicate response does not reveal prior issueUrl or issueNumber'
    );
    check(env.mock.requests.length === 1, 'duplicate content avoids upstream GitHub call');
  } finally {
    await env.close();
  }
}

/**
 * Concurrent submissions whose content is identical but whose client-generated
 * submission ids differ (two tabs, a double-tap that minted two ids) must still
 * create exactly one issue. The receipt of the winner is never leaked to the loser.
 */
async function testConcurrentDistinctIdsSameContent() {
  const env = await startEnv();
  try {
    env.mock.setDelayMs(150);
    const shared = uniquePayload({
      title: 'Crash when dragging a session row',
      steps: '1. Open the sidebar\n2. Drag a session row\n3. Release',
      expected: 'The row reorders and stays selected',
      actual: 'The renderer throws and the window goes blank',
    });
    const firstId = nextSubmissionId();
    const secondId = nextSubmissionId();

    const firstPromise = requestJson(env, 'POST', SUBMIT_PATH, {
      body: { ...shared, clientSubmissionId: firstId },
    });
    // Let the first request reach the upstream call so the second one is handled
    // while it is genuinely in flight.
    await delay(30);
    const second = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: { ...shared, clientSubmissionId: secondId },
    });
    const first = await firstPromise;

    check(
      env.mock.requests.length === 1,
      'concurrent in-flight submissions with different ids and identical content call GitHub once'
    );
    check(
      first.status === 201 &&
        first.json?.ok === true &&
        first.json?.deduplicated === false &&
        Number.isInteger(first.json?.issueNumber),
      'the first in-flight submission returns 201 deduplicated:false'
    );
    check(
      second.status === 409 &&
        second.json?.ok === false &&
        second.json?.code === 'E_BUG_REPORT_DUPLICATE' &&
        second.json?.message === 'A matching bug report was recently submitted.',
      'the concurrent duplicate returns 409 E_BUG_REPORT_DUPLICATE instead of a second issue'
    );
    check(
      second.json?.issueNumber === undefined && second.json?.issueUrl === undefined,
      'concurrent duplicate response omits issue receipt fields'
    );
    check(
      !second.text.includes(String(first.json?.issueNumber)) &&
        !second.text.includes(first.json?.issueUrl) &&
        !second.text.includes('github.com') &&
        !responseLeaksSecret(second, TOKEN),
      'concurrent duplicate response leaks no URL, issue number, or token'
    );

    // Once the in-flight call settled, the failed-content lock must be released so
    // a legitimately different report still goes through.
    env.mock.setDelayMs(0);
    const otherContent = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload({
        title: 'Completely different crash report',
        steps: '1. Open settings\n2. Toggle the theme\n3. Restart',
        expected: 'The theme persists across restarts',
        actual: 'The theme resets to light every restart',
      }),
    });
    check(otherContent.status === 201, 'distinct content still submits after the duplicate settles');
  } finally {
    await env.close();
  }
}

/**
 * With `trustProxy: true`, only the RIGHTMOST `X-Forwarded-For` entry was appended
 * by the trusted local proxy. Reading left-to-right lets an anonymous caller mint
 * a fresh per-IP bucket on every request by rotating a spoofed leftmost value; the
 * relay must therefore read right-to-left and see one stable bucket.
 */
async function testTrustProxyRightmostIp() {
  const env = await startEnv({
    trustProxy: true,
    ipMaxRequests: 1,
    ipDailyMaxRequests: 100,
    globalMaxRequests: 100,
  });
  try {
    const first = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.9' },
    });
    const second = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.9' },
    });
    check(first.status === 201, 'trusted-proxy first request for rightmost IP 203.0.113.9 succeeds');
    check(
      second.status === 429 &&
        second.json?.ok === false &&
        second.json?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
        Number(second.headers.get('retry-after')) >= 1,
      'rotating the spoofed leftmost XFF entry still hits the same rightmost-IP bucket (429)'
    );
    check(
      env.mock.requests.length === 1,
      'the spoofed-rotation request is rate limited before any GitHub call'
    );

    const otherRightmost = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.10' },
    });
    check(
      otherRightmost.status === 201,
      'a genuinely different rightmost IP is a different bucket'
    );

    const garbageRightmost = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': 'not-an-ip, 203.0.113.11' },
    });
    check(
      garbageRightmost.status === 201,
      'non-IP entries are skipped while scanning right-to-left'
    );
  } finally {
    await env.close();
  }
}

async function testRateLimiting() {
  const burstEnv = await startEnv({
    ipMaxRequests: 2,
    ipDailyMaxRequests: 100,
    globalMaxRequests: 100,
  });
  try {
    const first = await requestJson(burstEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    const second = await requestJson(burstEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(first.status === 201 && second.status === 201, 'burst test first two requests succeed');
    const third = await requestJson(burstEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    const retryHeader = third.headers.get('retry-after');
    check(
      third.status === 429 &&
        third.json?.ok === false &&
        third.json?.code === 'E_BUG_REPORT_RATE_LIMITED' &&
        third.json?.message === 'Too many bug reports. Please try again later.',
      'per-IP burst limit returns 429 E_BUG_REPORT_RATE_LIMITED'
    );
    check(
      retryHeader !== null && /^\d+$/.test(retryHeader) && Number(retryHeader) >= 1,
      'per-IP burst 429 includes integer Retry-After >= 1'
    );
    check(
      Number.isInteger(third.json?.retryAfterSec) &&
        third.json.retryAfterSec >= 1 &&
        String(third.json.retryAfterSec) === retryHeader,
      'per-IP burst 429 body retryAfterSec matches Retry-After'
    );
    check(
      burstEnv.mock.requests.length === 2,
      'rate-limited request makes no GitHub call'
    );
  } finally {
    await burstEnv.close();
  }

  const dailyEnv = await startEnv({
    ipMaxRequests: 100,
    ipDailyMaxRequests: 1,
    globalMaxRequests: 100,
  });
  try {
    const first = await requestJson(dailyEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    const second = await requestJson(dailyEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      first.status === 201 &&
        second.status === 429 &&
        second.json?.code === 'E_BUG_REPORT_RATE_LIMITED',
      'per-IP daily limit returns 429 E_BUG_REPORT_RATE_LIMITED'
    );
  } finally {
    await dailyEnv.close();
  }

  let fakeNow = 1_000_000;
  const clockEnv = await startEnv({
    ipMaxRequests: 1,
    ipDailyMaxRequests: 100,
    globalMaxRequests: 100,
    ipWindowMs: 10_000,
    now: () => fakeNow,
  });
  try {
    const first = await requestJson(clockEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    const second = await requestJson(clockEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '203.0.113.11' },
    });
    check(first.status === 201 && second.status === 429, 'injected clock burst limit blocks within window');
    check(
      second.json?.retryAfterSec === 10,
      'retryAfterSec reflects remaining burst window'
    );
    check(
      second.headers.get('retry-after') === '10',
      'Retry-After header reflects remaining burst window'
    );
    fakeNow += 10_001;
    const third = await requestJson(clockEnv, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      third.status === 201,
      'injected clock advances past burst window and allows request'
    );
  } finally {
    await clockEnv.close();
  }

  const globalEnv = await startEnv({
    ipMaxRequests: 100,
    ipDailyMaxRequests: 100,
    globalMaxRequests: 2,
    trustProxy: true,
  });
  try {
    const r1 = await requestJson(globalEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '203.0.113.1' },
    });
    const r2 = await requestJson(globalEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '203.0.113.2' },
    });
    const r3 = await requestJson(globalEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '203.0.113.3' },
    });
    check(
      r1.status === 201 &&
        r2.status === 201 &&
        r3.status === 429 &&
        r3.json?.code === 'E_BUG_REPORT_RATE_LIMITED',
      'global hourly limit returns 429 E_BUG_REPORT_RATE_LIMITED across distinct IPs'
    );
    const retryHeader = r3.headers.get('retry-after');
    check(
      retryHeader !== null &&
        Number(retryHeader) >= 1 &&
        Number.isInteger(r3.json?.retryAfterSec) &&
        r3.json.retryAfterSec >= 1,
      'global 429 includes Retry-After and retryAfterSec'
    );
    check(
      globalEnv.mock.requests.length === 2,
      'global limit prevents third upstream GitHub call'
    );
  } finally {
    await globalEnv.close();
  }
}

async function testDownstreamFailuresAndRetry() {
  const env = await startEnv();
  try {
    let mode = '500';
    env.mock.setResponder(() => {
      if (mode === '500') return { status: 500, body: { message: 'server error detail' } };
      if (mode === '503') {
        return { status: 503, headers: { 'Retry-After': '7' }, body: { message: 'busy' } };
      }
      if (mode === '403') {
        return {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 12),
          },
          body: { message: 'rate limit' },
        };
      }
      if (mode === 'forged') {
        return { status: 201, body: { number: 9, html_url: 'https://evil.example/issues/9' } };
      }
      if (mode === 'bad-number') {
        return {
          status: 201,
          body: {
            number: 0,
            html_url: `https://github.com/${FIXED_REPO}/issues/0`,
          },
        };
      }
      // `html_url` that names a different issue than `number`.
      if (mode === 'mismatch-number') {
        return {
          status: 201,
          body: {
            number: 9,
            html_url: `https://github.com/${FIXED_REPO}/issues/999`,
          },
        };
      }
      // `html_url` that is the right issue plus a query suffix.
      if (mode === 'query-url') {
        return {
          status: 201,
          body: {
            number: 9,
            html_url: `https://github.com/${FIXED_REPO}/issues/9?evil=1`,
          },
        };
      }
      if (mode === 'hash-suffix-url') {
        return {
          status: 201,
          body: {
            number: 9,
            html_url: `https://github.com/${FIXED_REPO}/issues/9#evil`,
          },
        };
      }
      if (mode === 'trailing-segment-url') {
        return {
          status: 201,
          body: {
            number: 9,
            html_url: `https://github.com/${FIXED_REPO}/issues/9/comments`,
          },
        };
      }
      return {
        status: 201,
        body: {
          number: 42,
          html_url: `https://github.com/${FIXED_REPO}/issues/42`,
        },
      };
    });

    const failedPayload = uniquePayload();
    const r500 = await requestJson(env, 'POST', SUBMIT_PATH, { body: failedPayload });
    check(
      r500.status === 502 &&
        r500.json?.ok === false &&
        r500.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR' &&
        r500.json?.message === 'Failed to submit bug report upstream. Please try again later.',
      'upstream 500 returns 502 E_BUG_REPORT_UPSTREAM_ERROR'
    );
    check(
      !responseLeaksSecret(r500, TOKEN) &&
        !responseLeaksSecret(r500, 'server error detail'),
      'upstream 500 error response leaks neither token nor upstream body'
    );
    check(env.mock.requests.length === 1, 'upstream 500 made one GitHub attempt');

    mode = 'success';
    const retry = await requestJson(env, 'POST', SUBMIT_PATH, { body: failedPayload });
    check(
      retry.status === 201 &&
        retry.json?.ok === true &&
        retry.json?.deduplicated === false &&
        retry.json?.issueNumber === 42,
      'immediate same-id retry after 500 succeeds with 201 once upstream recovers'
    );
    check(env.mock.requests.length === 2, 'retry after failure calls GitHub again');

    mode = '500';
    const hashPayload = uniquePayload();
    const hashFail = await requestJson(env, 'POST', SUBMIT_PATH, { body: hashPayload });
    check(hashFail.status === 502, 'second upstream 500 returns 502');
    mode = 'success';
    const sameContentDifferentId = {
      ...hashPayload,
      clientSubmissionId: nextSubmissionId(),
    };
    const afterHashFail = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: sameContentDifferentId,
    });
    check(
      afterHashFail.status === 201,
      'failed upstream submission does not record content hash'
    );

    mode = '503';
    const r503 = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      r503.status === 503 &&
        r503.json?.ok === false &&
        r503.json?.code === 'E_BUG_REPORT_UNAVAILABLE' &&
        r503.json?.message === 'Issue tracker is temporarily busy. Please try again later.',
      'upstream 503 returns 503 E_BUG_REPORT_UNAVAILABLE'
    );
    check(
      r503.json?.retryAfterSec === 7 && r503.headers.get('retry-after') === '7',
      'upstream 503 propagates Retry-After as retryAfterSec and header'
    );
    check(!responseLeaksSecret(r503, TOKEN), 'upstream 503 response leaks no token');

    mode = '403';
    const r403 = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      r403.status === 503 &&
        r403.json?.code === 'E_BUG_REPORT_UNAVAILABLE' &&
        Number.isInteger(r403.json?.retryAfterSec) &&
        r403.json.retryAfterSec >= 1,
      'upstream 403 with x-ratelimit-remaining:0 maps to 503 E_BUG_REPORT_UNAVAILABLE'
    );

    mode = 'forged';
    const forged = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      forged.status === 502 &&
        forged.json?.ok === false &&
        forged.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'forged html_url is rejected with 502 E_BUG_REPORT_UPSTREAM_ERROR'
    );
    check(
      !forged.text.includes('evil.example') && !responseLeaksSecret(forged, TOKEN),
      'forged receipt never leaks forged URL or token'
    );

    mode = 'bad-number';
    const badNumber = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      badNumber.status === 502 && badNumber.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'invalid issue number is rejected with 502'
    );

    // `isValidIssueReceipt` must compare the receipt to the exact canonical URL for
    // `data.number`. A prefix check accepts every one of the three forgeries below
    // and hands the user an issue the relay never created.
    mode = 'mismatch-number';
    const mismatchNumber = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
    });
    check(
      mismatchNumber.status === 502 &&
        mismatchNumber.json?.ok === false &&
        mismatchNumber.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'html_url naming a different issue number than `number` is rejected with 502'
    );
    check(
      !mismatchNumber.text.includes('/issues/999') &&
        !responseLeaksSecret(mismatchNumber, TOKEN),
      'mismatched-issue receipt leaks neither the forged URL nor the token'
    );

    mode = 'query-url';
    const queryUrl = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      queryUrl.status === 502 &&
        queryUrl.json?.ok === false &&
        queryUrl.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'html_url with an appended query string is rejected with 502'
    );
    check(
      !queryUrl.text.includes('evil=1') && !responseLeaksSecret(queryUrl, TOKEN),
      'query-appended receipt leaks neither the forged URL nor the token'
    );

    mode = 'hash-suffix-url';
    const hashUrl = await requestJson(env, 'POST', SUBMIT_PATH, { body: uniquePayload() });
    check(
      hashUrl.status === 502 && hashUrl.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'html_url with an appended fragment is rejected with 502'
    );

    mode = 'trailing-segment-url';
    const trailingSegment = await requestJson(env, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
    });
    check(
      trailingSegment.status === 502 &&
        trailingSegment.json?.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'html_url with a trailing path segment is rejected with 502'
    );
  } finally {
    await env.close();
  }
}

function testUrlValidationAndConstants() {
  check(
    validateGitHubApiBaseUrl('https://api.github.com') === DEFAULT_GITHUB_API_BASE_URL,
    'validateGitHubApiBaseUrl accepts https://api.github.com'
  );
  check(
    validateGitHubApiBaseUrl('http://127.0.0.1:12345') === 'http://127.0.0.1:12345',
    'validateGitHubApiBaseUrl accepts loopback http://127.0.0.1:12345'
  );
  check(
    validateGitHubApiBaseUrl('http://localhost:12345') === 'http://localhost:12345',
    'validateGitHubApiBaseUrl accepts loopback http://localhost:12345'
  );
  check(
    validateGitHubApiBaseUrl('http://[::1]:12345') === 'http://[::1]:12345',
    'validateGitHubApiBaseUrl accepts loopback http://[::1]:12345'
  );
  check(
    validateGitHubApiBaseUrl('https://ghe.example.com/api/v3/') ===
      'https://ghe.example.com/api/v3',
    'validateGitHubApiBaseUrl accepts https base and normalizes trailing slash'
  );

  const rejects = [
    ['http://api.github.com', 'http non-loopback'],
    ['https://user:pass@api.github.com', 'https embedded credentials'],
    ['https://api.github.com/#fragment', 'https fragment'],
    ['https://api.github.com/?query=1', 'https query'],
    ['ftp://api.github.com', 'non-http protocol'],
    ['', 'empty string'],
    ['not-a-url', 'malformed URL'],
    [123, 'non-string value'],
  ];
  for (const [value, label] of rejects) {
    let threw = false;
    try {
      validateGitHubApiBaseUrl(value);
    } catch {
      threw = true;
    }
    check(threw, `validateGitHubApiBaseUrl rejects ${label}`);
  }

  check(FIXED_REPO === 'haoyiyin/fatiaoagent', 'FIXED_REPO is the fixed target repository');
  check(
    DEFAULT_GITHUB_API_BASE_URL === 'https://api.github.com',
    'DEFAULT_GITHUB_API_BASE_URL is GitHub public API'
  );
  check(
    HEALTH_PATH === '/healthz' && SUBMIT_PATH === '/api/public/fatiaoagent/bug-reports',
    'fixed route paths match contract'
  );
  check(
    BUG_REPORT_LIMITS.MAX_BODY_BYTES === 16384 &&
      BUG_REPORT_LIMITS.TITLE_MIN === 5 &&
      BUG_REPORT_LIMITS.TITLE_MAX === 120 &&
      BUG_REPORT_LIMITS.STEPS_MIN === 10 &&
      BUG_REPORT_LIMITS.STEPS_MAX === 2000 &&
      BUG_REPORT_LIMITS.EXPECTED_MIN === 5 &&
      BUG_REPORT_LIMITS.EXPECTED_MAX === 1000 &&
      BUG_REPORT_LIMITS.ACTUAL_MIN === 5 &&
      BUG_REPORT_LIMITS.ACTUAL_MAX === 1000 &&
      BUG_REPORT_LIMITS.SUBMISSION_ID_RE instanceof RegExp &&
      BUG_REPORT_LIMITS.LOCALE_RE instanceof RegExp,
    'BUG_REPORT_LIMITS exposes frozen numeric bounds and regexes'
  );
}

async function testNegativeControls() {
  const source = readFileSync(new URL('./relay.mjs', import.meta.url), 'utf8');
  const mutate = (from, to) => {
    const mutated = source.replace(from, to);
    if (mutated === source) {
      throw new Error(`negative control setup failed: pattern not found: ${from}`);
    }
    return mutated;
  };
  const importSource = (code) =>
    import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);

  const mutatedRepoSource = mutate(
    "export const FIXED_REPO = 'haoyiyin/fatiaoagent';",
    "export const FIXED_REPO = 'attacker/evil';"
  );
  const mutatedRepoModule = await importSource(mutatedRepoSource);
  const fixedRepoAssertion = (moduleValue) => moduleValue.FIXED_REPO === 'haoyiyin/fatiaoagent';
  check(fixedRepoAssertion({ FIXED_REPO }) === true, 'fixed repo assertion passes on real module');
  check(
    fixedRepoAssertion(mutatedRepoModule) === false,
    'NEG: mutating FIXED_REPO trips fixed-repo assertion'
  );
  check(
    mutatedRepoModule.FIXED_REPO === 'attacker/evil',
    'NEG setup: mutated FIXED_REPO loaded in-memory'
  );

  const mutatedConfirmSource = mutate('if (input.confirmPublic !== true) {', 'if (false) {');
  const mutatedConfirmModule = await importSource(mutatedConfirmSource);
  const noConfirmPayload = validPayload();
  delete noConfirmPayload.confirmPublic;
  const realConfirmResult = validateBugReportPayload(noConfirmPayload);
  check(
    realConfirmResult.ok === false && realConfirmResult.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    'real validator rejects missing confirmPublic'
  );
  const mutatedConfirmResult = mutatedConfirmModule.validateBugReportPayload(noConfirmPayload);
  check(
    mutatedConfirmResult.ok === true,
    'NEG: stripping confirmPublic validation makes omitted-confirm payload pass (confirm assertion would catch)'
  );

  const leakedTokenObject = {
    ok: false,
    code: 'E_BUG_REPORT_UPSTREAM_ERROR',
    message: `upstream failed with ${TOKEN}`,
  };
  check(
    objectLeaksSecret(leakedTokenObject, TOKEN) === true,
    'NEG: token leak scanner detects a token in an error message'
  );
  check(
    objectLeaksSecret({ ok: false, message: 'Failed to submit bug report upstream.' }, TOKEN) ===
      false,
    'NEG: token leak scanner does not false-positive on clean error'
  );
  check(!source.includes(TOKEN), 'relay.mjs does not embed a token literal');

  // NEG: read X-Forwarded-For left-to-right again and the spoofed-leftmost
  // rotation must succeed — proving the rightmost-IP gate above is real.
  const leftToRightSource = mutate(
    '      for (let i = parts.length - 1; i >= 0; i -= 1) {',
    '      for (let i = 0; i < parts.length; i += 1) {'
  );
  const leftToRightModule = await importSource(leftToRightSource);
  check(
    leftToRightModule.startBugReportRelayServer !== startBugReportRelayServer,
    'NEG setup: left-to-right XFF relay loaded in-memory'
  );
  const leftToRightEnv = await startEnvFromModule(leftToRightModule, {
    trustProxy: true,
    ipMaxRequests: 1,
    ipDailyMaxRequests: 100,
    globalMaxRequests: 100,
  });
  try {
    const first = await requestJson(leftToRightEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.9' },
    });
    const second = await requestJson(leftToRightEnv, 'POST', SUBMIT_PATH, {
      body: uniquePayload(),
      headers: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.9' },
    });
    check(
      first.status === 201 && second.status === 201 && leftToRightEnv.mock.requests.length === 2,
      'NEG: left-to-right XFF extraction lets a spoofed leftmost rotation bypass the burst limit (the 429 gate above is real)'
    );
  } finally {
    await leftToRightEnv.close();
  }

  // NEG: drop the in-flight content-hash guard and the same concurrency scenario
  // must file two issues.
  const noInFlightSource = mutate(
    '    if (inFlightContentHashes.has(contentHash)) {',
    '    if (false) {'
  );
  const noInFlightModule = await importSource(noInFlightSource);
  const noInFlightEnv = await startEnvFromModule(noInFlightModule);
  try {
    noInFlightEnv.mock.setDelayMs(150);
    const shared = uniquePayload({
      title: 'NEG control crash report',
      steps: '1. Open the sidebar\n2. Drag a row\n3. Release',
      expected: 'The row reorders silently',
      actual: 'The renderer throws an error',
    });
    const firstPromise = requestJson(noInFlightEnv, 'POST', SUBMIT_PATH, {
      body: { ...shared, clientSubmissionId: nextSubmissionId() },
    });
    await delay(30);
    const second = await requestJson(noInFlightEnv, 'POST', SUBMIT_PATH, {
      body: { ...shared, clientSubmissionId: nextSubmissionId() },
    });
    const first = await firstPromise;
    check(
      first.status === 201 &&
        second.status === 201 &&
        noInFlightEnv.mock.requests.length === 2,
      'NEG: without the in-flight content-hash guard two concurrent identical reports file two issues'
    );
  } finally {
    await noInFlightEnv.close();
  }
}

async function run() {
  console.log('Running deploy/bug-report-relay/relay.selfcheck.mjs');
  await testHealthAndUnconfigured();
  await testHappyPath();
  await testPrivacyAndSchemaRejections();
  await testIdempotencyAndConcurrency();
  await testContentHashDuplicate();
  await testConcurrentDistinctIdsSameContent();
  await testRateLimiting();
  await testTrustProxyRightmostIp();
  await testDownstreamFailuresAndRetry();
  testUrlValidationAndConstants();
  await testNegativeControls();
}

try {
  await run();
} catch (err) {
  check(false, `unexpected exception: ${err && err.message ? err.message : String(err)}`);
} finally {
  for (const closeFn of cleanups.reverse()) {
    try {
      await closeFn();
    } catch {
      // ignore cleanup errors
    }
  }
}

console.log(`Assertions: ${assertionCount}, failures: ${failureCount}`);
if (failureCount > 0) {
  console.error(`FAIL: ${failureCount} assertion(s) failed`);
  process.exitCode = 1;
} else {
  console.log('PASS: all selfcheck assertions passed');
}
